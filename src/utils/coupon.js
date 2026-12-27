// Only an omitted coupon means no discount. Reject malformed or multiple codes.
function calculateCoupon(subtotal, couponCode) {
  if (couponCode === undefined) return { code: null, discount: 0 };
  const code = typeof couponCode === 'string' ? couponCode.trim().toUpperCase() : null;

  switch (code) {
    case 'FLOWER100':
      if (subtotal < 800) return { error: '商品小計須滿 800 元才能使用 FLOWER100' };
      return { code, discount: 100 };
    case 'SPRING10':
      return { code, discount: Math.min(300, Math.round(subtotal / 10)) };
    case 'SUMMER50':
      return { error: '優惠碼已失效' };
    default:
      return { error: '請提供一組有效的優惠碼' };
  }
}

module.exports = { calculateCoupon };
