import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

declare const Deno: any;

const envStoreName = Deno.env.get("SHOPIFY_STORE_NAME") || "c04z0k-00";
const STORE_NAME = envStoreName.replace(/\.myshopify\.com/i, "").trim();
const API_VERSION = "2024-01";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

let cachedToken: string | null = null;
let tokenExpiryTime = 0;

async function getShopifyAccessToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && tokenExpiryTime > now + 120) {
    return cachedToken;
  }

  const clientId = Deno.env.get("SHOPIFY_CLIENT_ID");
  const clientSecret = Deno.env.get("SHOPIFY_CLIENT_SECRET");
  if (!clientId || !clientSecret) {
    throw new Error("Missing SHOPIFY_CLIENT_ID or SHOPIFY_CLIENT_SECRET");
  }

  const res = await fetch(`https://${STORE_NAME}.myshopify.com/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "client_credentials",
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Shopify auth failed (${res.status}): ${errText}`);
  }

  const data = await res.json();
  if (!data.access_token) {
    throw new Error("Shopify auth succeeded but no access_token returned");
  }

  cachedToken = data.access_token;
  tokenExpiryTime = now + (data.expires_in || 86399);
  return cachedToken!;
}

async function computeShopifyHmac(bodyText: string, secret: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(bodyText));
  const bytes = new Uint8Array(sig);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function fetchShopifyOrdersSince(accessToken: string, sinceIso: string): Promise<any[]> {
  let allOrders: any[] = [];
  let url: string | null =
    `https://${STORE_NAME}.myshopify.com/admin/api/${API_VERSION}/orders.json?status=any&created_at_min=${encodeURIComponent(sinceIso)}&limit=250`;

  while (url) {
    const res = await fetch(url, {
      method: "GET",
      headers: { "X-Shopify-Access-Token": accessToken },
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Failed to fetch Shopify orders (${res.status}): ${errText}`);
    }
    const data = await res.json();
    if (Array.isArray(data.orders)) {
      allOrders = allOrders.concat(data.orders);
    }

    const linkHeader = res.headers.get("link");
    url = null;
    if (linkHeader) {
      const nextMatch = linkHeader.match(/<([^>]+)>;\s*rel="next"/);
      if (nextMatch) url = nextMatch[1];
    }
  }
  return allOrders;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    const body = await req.json().catch(() => ({}));
    const mode = body.mode === "sync" ? "sync" : "preview";
    const hoursBack = Math.min(Math.max(Number(body.hours_back) || 12, 1), 168);
    const sinceIso = body.since_iso || new Date(Date.now() - hoursBack * 60 * 60 * 1000).toISOString();

    if (mode === "sync") {
      const authHeader = req.headers.get("authorization") || "";
      const token = authHeader.replace(/^Bearer\s+/i, "").trim();
      const { data: userData, error: userErr } = await supabase.auth.getUser(token);
      if (userErr || !userData?.user) {
        return new Response(JSON.stringify({ error: "Authentication required for sync mode." }), {
          status: 401,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
      const { data: profile } = await supabase
        .from("user_profiles")
        .select("role, is_active")
        .eq("id", userData.user.id)
        .maybeSingle();

      if (!profile || profile.is_active === false || !["Admin", "SuperAdmin"].includes(profile.role)) {
        return new Response(JSON.stringify({ error: "Admin permissions required for sync mode." }), {
          status: 403,
          headers: { "Content-Type": "application/json", ...corsHeaders },
        });
      }
    }

    const accessToken = await getShopifyAccessToken();
    const shopifyOrders = await fetchShopifyOrdersSince(accessToken, sinceIso);

    const shopifyIds = shopifyOrders.map((o) => String(o.id));
    let existingSet = new Set<string>();
    if (shopifyIds.length > 0) {
      const { data: existingRows, error: exErr } = await supabase
        .from("orders")
        .select("shopify_order_id")
        .in("shopify_order_id", shopifyIds);
      if (exErr) throw exErr;
      existingSet = new Set((existingRows || []).map((r: any) => String(r.shopify_order_id)));
    }

    const missingOrders = shopifyOrders
      .filter((o) => !existingSet.has(String(o.id)))
      .sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());

    const summarize = (o: any) => ({
      shopify_order_id: String(o.id),
      order_name: o.name,
      created_at: o.created_at,
      total_price: o.total_price,
      currency: o.currency,
      financial_status: o.financial_status,
      fulfillment_status: o.fulfillment_status,
      cancelled_at: o.cancelled_at || null,
      items_count: Array.isArray(o.line_items) ? o.line_items.reduce((s: number, i: any) => s + (i.quantity || 1), 0) : 0,
      items_summary: Array.isArray(o.line_items)
        ? o.line_items.map((i: any) => `${i.quantity}x ${i.title}${i.variant_title && i.variant_title !== "Default Title" ? ` (${i.variant_title})` : ""}`).join(", ")
        : "",
    });

    if (mode === "preview") {
      return new Response(
        JSON.stringify({
          mode: "preview",
          since_iso: sinceIso,
          total_shopify_orders: shopifyOrders.length,
          already_in_erp: existingSet.size,
          missing_count: missingOrders.length,
          missing_orders: missingOrders.map(summarize),
        }),
        { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } }
      );
    }

    const webhookSecret = Deno.env.get("SHOPIFY_WEBHOOK_SECRET");
    if (!webhookSecret) {
      throw new Error("Missing SHOPIFY_WEBHOOK_SECRET for webhook replay");
    }

    const webhookUrl = `${supabaseUrl}/functions/v1/shopify-webhook`;
    const onlyIds: string[] | null = Array.isArray(body.order_ids) ? body.order_ids.map(String) : null;
    const targetOrders = onlyIds
      ? missingOrders.filter((o) => onlyIds.includes(String(o.id)))
      : missingOrders;

    const results: any[] = [];
    for (const order of targetOrders) {
      const rawPayload = JSON.stringify(order);
      const hmac = await computeShopifyHmac(rawPayload, webhookSecret);
      const whRes = await fetch(webhookUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Shopify-Topic": "orders/create",
          "X-Shopify-Hmac-Sha256": hmac,
          "X-Shopify-Shop-Domain": `${STORE_NAME}.myshopify.com`,
        },
        body: rawPayload,
      });
      const whBody = await whRes.json().catch(async () => ({ raw: await whRes.text() }));
      results.push({
        shopify_order_id: String(order.id),
        order_name: order.name,
        status: whRes.status,
        ok: whRes.ok,
        response: whBody,
      });
    }

    return new Response(
      JSON.stringify({
        mode: "sync",
        since_iso: sinceIso,
        processed_count: results.length,
        succeeded_count: results.filter((r) => r.ok).length,
        failed_count: results.filter((r) => !r.ok).length,
        results,
      }),
      { status: 200, headers: { "Content-Type": "application/json", ...corsHeaders } }
    );
  } catch (error: any) {
    console.error("sync-shopify-orders error:", error);
    return new Response(JSON.stringify({ error: error.message || String(error) }), {
      status: 500,
      headers: { "Content-Type": "application/json", ...corsHeaders },
    });
  }
});
