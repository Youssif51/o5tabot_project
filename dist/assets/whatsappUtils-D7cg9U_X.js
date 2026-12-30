var e=(e,t=null,n=null)=>{if(!e)return``;let r=String(e||``).replace(/\D/g,``);if(r.startsWith(`01`)&&r.length===11?r=`2`+r:r.startsWith(`1`)&&r.length===10?r=`20`+r:r.startsWith(`201`)&&r.length,!r)return``;if(!t)return`https://wa.me/${r}`;let i=t.id||``,a=parseFloat(t.totalValue||t.total_value)||0,o=t.status||`Pending`,s=``;if(o===`Shipped`)s=`مساء الخير من متجر أخطبوط.
بخصوص طلبك رقم *#${i}*:
الطلب خرج مع شركة الشحن وحالياً في طريقه لحضرتك.
لو عندك أي استفسار أو للتنسيق مع مندوب التوصيل إحنا في خدمتك دائماً!`;else if(o===`Completed`||o===`Delivered`)s=`مساء الخير من متجر أخطبوط.
بخصوص طلبك رقم *#${i}*:
الطلب تم توصيله لحضرتك، وحابين نتطمن إن كل حاجة تمام ونالت إعجابك!`;else if(o===`Cancelled`||o===`Rejected`)s=`مساء الخير من متجر أخطبوط.
بخصوص طلبك رقم *#${i}*:
حابين نتواصل مع حضرتك بخصوص طلبك، ولو في أي استفسار إحنا في الخدمة.`;else{let e=(t.items||[]).map(e=>{let t=n?n(e.variantSku||e.variant_sku||e.sku,e.productName||e.product_name,e.variantName||e.variant_name):e.productName||e.product_name||e.variantSku||e.sku||`منتج`,r=parseFloat(e.price)||0,i=parseInt(e.quantity)||1;return`- ${t} (${r} ج)${i>1?` (الكمية: ${i})`:``}`}).join(`
`);s=`مساء الخير من متجر أخطبوط.
بخصوص طلبك رقم *#${i}*:
${e?`${e}\n`:``}*المبلغ المطلوب:* ${a} ج

لتأكيد الحجز:
1- عربون *50 ج* والباقي عند الاستلام.
2- أو دفع المبلغ بالكامل.

طرق الدفع: InstaPay / فودافون كاش.
نبدأ نجهز لحضرتك؟`}return`https://wa.me/${r}?text=${encodeURIComponent(s)}`};export{e as t};