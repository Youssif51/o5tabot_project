import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Normalize phone helper
function normalizePhone(phoneStr: string | null | undefined): string {
  if (!phoneStr) return "";
  let cleaned = phoneStr.replace(/\D/g, "");
  if (cleaned.startsWith("20") && cleaned.length > 10) {
    cleaned = cleaned.substring(2);
  }
  if (cleaned.length === 10 && !cleaned.startsWith("0")) {
    cleaned = "0" + cleaned;
  }
  if (cleaned.length > 11) {
    cleaned = cleaned.substring(cleaned.length - 11);
  }
  return cleaned;
}

// Fetch helper function with exponential backoff retry for transient failures (e.g. 5xx or 429 status codes)
async function fetchWithRetry(url: string, options: any, retries = 3, delay = 1000): Promise<Response> {
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, options);
      if (res.status >= 500 || res.status === 429) {
        console.warn(`Bosta API returned status ${res.status}. Retrying ${i + 1}/${retries} after ${delay * Math.pow(2, i)}ms...`);
        await new Promise(r => setTimeout(r, delay * Math.pow(2, i)));
        continue;
      }
      return res;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.error(`Bosta API request error: ${errMsg}. Retrying ${i + 1}/${retries} after ${delay * Math.pow(2, i)}ms...`);
      if (i === retries - 1) throw err;
      await new Promise(r => setTimeout(r, delay * Math.pow(2, i)));
    }
  }
  return fetch(url, options);
}

// In-memory cache for merchant default pickup location (saves ~400-600ms Bosta HTTP roundtrip per order)
let cachedPickupAddress: Record<string, any> | null = null;
let cachedPickupExpiry = 0;
const PICKUP_CACHE_TTL_MS = 15 * 60 * 1000;

async function getBostaPickupAddress(bostaApiKey: string): Promise<{ pickupAddress: Record<string, any> | null; status?: number; error?: string }> {
  const now = Date.now();
  if (cachedPickupAddress && now < cachedPickupExpiry) {
    return { pickupAddress: cachedPickupAddress };
  }

  console.log("Fetching pickup locations from Bosta (cache miss)...");
  const pickupRes = await fetchWithRetry('https://api.bosta.co/api/v2/pickup-locations', {
    headers: { 'Authorization': bostaApiKey }
  });

  if (!pickupRes.ok) {
    const errText = await pickupRes.text();
    console.error("Bosta pickup locations fetch failed:", errText);
    return { pickupAddress: null, status: 502, error: "Failed to fetch merchant pickup location from Bosta." };
  }

  const pickupData = await pickupRes.json();
  let pickupAddress: Record<string, any> | null = null;
  if (pickupData.success && pickupData.data && pickupData.data.list && pickupData.data.list.length > 0) {
    const defaultLoc = pickupData.data.list.find((l: any) => l.isDefault) || pickupData.data.list[0];
    if (defaultLoc && defaultLoc.address) {
      pickupAddress = {
        city: defaultLoc.address.city.name,
        zoneId: defaultLoc.address.zone?._id,
        districtId: defaultLoc.address.district?._id,
        firstLine: defaultLoc.address.firstLine,
        secondLine: defaultLoc.address.secondLine,
        buildingNumber: defaultLoc.address.buildingNumber,
        floor: defaultLoc.address.floor,
        apartment: defaultLoc.address.apartment,
        contactPerson: {
          name: "INV",
          phone: defaultLoc.contactPerson?.phone || "+201204819621"
        }
      };
    }
  }

  if (!pickupAddress) {
    return {
      pickupAddress: null,
      status: 412,
      error: "No active pickup locations found in your Bosta merchant account. Please add one in Bosta Dashboard first."
    };
  }

  cachedPickupAddress = pickupAddress;
  cachedPickupExpiry = now + PICKUP_CACHE_TTL_MS;
  return { pickupAddress };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    // 1. Authenticate calling user using Supabase auth
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "Missing authorization header." }), {
        status: 401,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    const supabaseClient = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_ANON_KEY')!,
      { global: { headers: { Authorization: authHeader } } }
    );

    // Parse body and verify user auth in parallel
    const [{ data: { user }, error: userErr }, body] = await Promise.all([
      supabaseClient.auth.getUser(),
      req.json()
    ]);

    if (userErr || !user) {
      return new Response(JSON.stringify({ error: "Unauthorized access." }), {
        status: 401,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    // 2. Read Request Parameters
    const { orderId, bostaMetadata, depositAmount, creatorName, depositReceiverId } = body;
    if (!orderId || !bostaMetadata) {
      return new Response(JSON.stringify({ error: "Missing required parameters: orderId or bostaMetadata." }), {
        status: 400,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    // Get Bosta API Key from environment
    const bostaApiKey = Deno.env.get('BOSTA_API_KEY');
    if (!bostaApiKey) {
      return new Response(JSON.stringify({ error: "Bosta API Key is not set in Supabase environment secrets." }), {
        status: 500,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    // Initialize Supabase admin client
    const supabaseAdmin = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    );

    // Fetch order details, order items, and cached/live Bosta pickup location in parallel
    const [
      { data: order, error: orderErr },
      { data: orderItems, error: itemsErr },
      pickupResult
    ] = await Promise.all([
      supabaseAdmin.from('orders').select('*').eq('id', orderId).single(),
      supabaseAdmin.from('order_items').select('*').eq('order_id', orderId),
      getBostaPickupAddress(bostaApiKey)
    ]);

    if (orderErr || !order) {
      return new Response(JSON.stringify({ error: `Order ${orderId} not found.` }), {
        status: 404,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    // AUDIT SECURITY GUARD: Block shipment creation ONLY if deposit status is unconfirmed (rejected)
    if (order.deposit_status === 'unconfirmed') {
      return new Response(JSON.stringify({ error: "لا يمكن إنشاء شحنة بوسطة لطلب فيه عربون غير مستلم وتحت المراجعة الرقابية." }), {
        status: 400,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    // CRITICAL CONCURRENCY CHECK: Prevent duplicate Bosta shipment creation
    let hasBostaDelivery = false;
    let isReviewed = false;
    if (order.address && order.address.startsWith('{')) {
      try {
        const parsed = JSON.parse(order.address);
        if (parsed.bostaTrackingNumber || parsed.bostaDeliveryId) {
          hasBostaDelivery = true;
        }
        if (parsed.isReviewed || parsed.is_reviewed) {
          isReviewed = true;
        }
      } catch (e) {}
    }

    if (hasBostaDelivery || order.status === 'Completed' || order.status === 'Cancelled' || order.status === 'Shipped') {
      return new Response(JSON.stringify({ 
        error: "هذا الطلب تم شحنه أو إتمامه أو إلغاؤه بالفعل أو تم إنشاء بوليصة له!" 
      }), {
        status: 400,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    if (itemsErr || !orderItems || orderItems.length === 0) {
      return new Response(JSON.stringify({ error: "Order contains no line items to ship." }), {
        status: 400,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    if (!pickupResult.pickupAddress) {
      return new Response(JSON.stringify({ error: pickupResult.error || "Failed to fetch merchant pickup location from Bosta." }), {
        status: pickupResult.status || 502,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }
    const pickupAddress = pickupResult.pickupAddress;

    // 4. Format Receiver Info
    const fullName = (order.client || "").trim();
    const nameParts = fullName.split(/\s+/);
    const firstName = nameParts[0] || "العميل";
    const lastName = nameParts.slice(1).join(" ") || ".";

    let phone = "";
    let secondPhone = "";
    let customerEmail = "";
    let detailAddress = "";
    if (order.address && order.address.startsWith('{')) {
      try {
        const parsed = JSON.parse(order.address);
        phone = parsed.phone || "";
        secondPhone = parsed.secondPhone || "";
        detailAddress = parsed.detailAddress || "";
      } catch (e) {}
    } else {
      detailAddress = order.address || "";
    }

    // Fetch customer fallback (if needed) and product variants in parallel
    const skus = orderItems.map((item: any) => item.variant_sku);
    const [customerResult, { data: variantsData }] = await Promise.all([
      (!phone && order.customer_id)
        ? supabaseAdmin.from('customers').select('phone, email').eq('id', order.customer_id).single()
        : Promise.resolve({ data: null }),
      supabaseAdmin.from('product_variants').select('sku, name, product_id, retail_price').in('sku', skus)
    ]);

    if (customerResult?.data) {
      phone = customerResult.data.phone || "";
      customerEmail = customerResult.data.email || "";
    }

    const normalizedPhone = normalizePhone(phone);
    const normalizedSecondPhone = normalizePhone(secondPhone);

    if (!normalizedPhone) {
      return new Response(JSON.stringify({ error: "Missing receiver phone number or invalid format." }), {
        status: 400,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    // 5. Only query products table if any order item lacks denormalized product_name
    const needsProductLookup = orderItems.some((item: any) => !item.product_name);
    let productsData: any[] = [];
    if (needsProductLookup && variantsData && variantsData.length > 0) {
      const productIds = Array.from(new Set(variantsData.map((v: any) => v.product_id).filter(Boolean)));
      if (productIds.length > 0) {
        const { data } = await supabaseAdmin
          .from('products')
          .select('id, name')
          .in('id', productIds);
        productsData = data || [];
      }
    }

    const totalQty = orderItems.reduce((sum: number, item: any) => sum + (item.quantity || 0), 0);
    const itemsDescription = orderItems.map((item: any) => {
      // 1. Try denormalized names stored in order_items first
      let prodName = item.product_name;
      let optName = item.variant_name || '';

      // 2. Fallback to product/variant lookup from database if empty
      if (!prodName) {
        const variant = (variantsData || []).find((v: any) => v.sku === item.variant_sku);
        const product = variant ? productsData.find((p: any) => p.id === variant.product_id) : null;
        prodName = product ? product.name : "منتج"; // Fallback to "منتج" instead of variant_sku
        optName = variant ? variant.name : '';
      }

      const displayName = (optName && optName !== 'Standard Option' && optName !== 'Default Title')
        ? `${prodName} (${optName})`
        : prodName;
      return `${item.quantity}x ${displayName}`;
    }).join(", ");
    
    const orderTotal = parseFloat(order.total_value) || 0;
    const codAmount = Math.max(0, orderTotal - (parseFloat(depositAmount) || 0));
    
    // Goods Info Amount should be the original products subtotal (before order discounts) using original retail prices
    const grossProductsTotal = orderItems.reduce((sum: number, item: any) => {
      const variant = (variantsData || []).find((v: any) => v.sku === item.variant_sku);
      const originalPrice = variant ? (parseFloat(variant.retail_price) || 0) : (parseFloat(item.price) || 0);
      return sum + (originalPrice * (parseInt(item.quantity) || 0));
    }, 0);

    // Ensure address line 1 is at least 5 characters
    let firstLine = detailAddress.trim();
    if (firstLine.length < 5) {
      firstLine = `${firstLine} - المحافظة أو المنطقة`;
    }

    const productValueAmount = grossProductsTotal < 1000 ? grossProductsTotal + 100 : grossProductsTotal;

    const bostaPayload = {
      type: 10, // Send / Deliver
      specs: {
        packageType: "Small",
        packageDetails: {
          itemsCount: totalQty,
          description: itemsDescription.substring(0, 500)
        }
      },
      goodsInfo: {
        amount: productValueAmount,
        notes: itemsDescription.substring(0, 500)
      },
      cod: codAmount,
      allowToOpenPackage: bostaMetadata.allowToOpenPackage !== undefined ? bostaMetadata.allowToOpenPackage : true,
      dropOffAddress: {
        city: bostaMetadata.bostaCityName, // Bosta English city name
        districtId: bostaMetadata.bostaDistrictId,
        zoneId: bostaMetadata.bostaZoneId,
        firstLine: firstLine,
        isWorkAddress: false
      },
      pickupAddress: pickupAddress,
      businessReference: order.id,
      receiver: {
        firstName: firstName,
        lastName: lastName,
        phone: normalizedPhone,
        ...(normalizedSecondPhone && { secondPhone: normalizedSecondPhone }),
        email: customerEmail || undefined
      }
    };

    console.log("Sending payload to Bosta API:", JSON.stringify(bostaPayload, null, 2));

    // 6. Send request to Bosta with retry capability
    const bostaRes = await fetchWithRetry('https://api.bosta.co/api/v2/deliveries?apiVersion=1', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': bostaApiKey
      },
      body: JSON.stringify(bostaPayload)
    });

    const bostaData = await bostaRes.json();
    console.log("Bosta Create Delivery Response:", JSON.stringify(bostaData, null, 2));

    if (!bostaRes.ok || !bostaData.success) {
      return new Response(JSON.stringify({ 
        error: bostaData.message || "Failed to create delivery in Bosta API.", 
        bostaRaw: bostaData 
      }), {
        status: 502,
        headers: { "Content-Type": "application/json", ...corsHeaders }
      });
    }

    // 7. Update orders address field with Bosta tracking info
    const updatedAddressObj = {
      detailAddress: firstLine,
      phone: normalizedPhone,
      bostaCityCode: bostaMetadata.bostaCityCode,
      bostaCityName: bostaMetadata.bostaCityName,
      bostaDistrictId: bostaMetadata.bostaDistrictId,
      bostaDistrictName: bostaMetadata.bostaDistrictName,
      bostaZoneId: bostaMetadata.bostaZoneId,
      bostaDeliveryId: bostaData.data._id,
      bostaTrackingNumber: bostaData.data.trackingNumber,
      bostaStateCode: 10,
      bostaStateName: "طلب بيك أب جديد"
    };

    // We update address, deposit, created_by, deposit_receiver_id in DB atomically on the server
    const updateDbPayload: Record<string, any> = {
      address: JSON.stringify(updatedAddressObj),
      deposit: depositAmount,
      status: 'Pending'
    };
    if (creatorName && creatorName !== 'Shopify Webhook') {
      updateDbPayload.created_by = creatorName;
    }
    if (depositReceiverId) {
      updateDbPayload.deposit_receiver_id = depositReceiverId;
    }

    const { error: dbErr } = await supabaseAdmin
      .from('orders')
      .update(updateDbPayload)
      .eq('id', orderId);

    if (dbErr) {
      console.error("Failed to update order tracking details in DB:", dbErr);
    }

    return new Response(JSON.stringify({
      success: true,
      trackingNumber: bostaData.data.trackingNumber,
      deliveryId: bostaData.data._id,
      updatedAddress: JSON.stringify(updatedAddressObj)
    }), {
      status: 200,
      headers: { "Content-Type": "application/json", ...corsHeaders }
    });

  } catch (err: any) {
    console.error("Unhandled error in create-bosta-delivery:", err);
    return new Response(JSON.stringify({ error: err.message || "Internal server error." }), {
      status: 500,
      headers: { "Content-Type": "application/json", ...corsHeaders }
    });
  }
});
