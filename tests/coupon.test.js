const { calculateCoupon } = require('../src/utils/coupon');

describe('Coupon', () => {
  it('keeps the original amount when no code is supplied', () => {
    expect(calculateCoupon(800)).toEqual({ code: null, discount: 0 });
  });

  it('normalizes the code and includes the exact threshold', () => {
    expect(calculateCoupon(800, ' flower100 ')).toEqual({ code: 'FLOWER100', discount: 100 });
    expect(calculateCoupon(799, 'FLOWER100').error).toBeTruthy();
  });

  it.each([[1234, 123], [1235, 124], [3500, 300]])('rounds and caps 10%% of %i', (subtotal, discount) => {
    expect(calculateCoupon(subtotal, 'Spring10')).toEqual({ code: 'SPRING10', discount });
  });

  it.each(['summer50', 'unknown', '', null, 123, ['FLOWER100', 'SPRING10']].map(code => [code]))(
    'rejects invalid or multiple codes (%j)', code => {
      expect(calculateCoupon(1000, code).error).toBeTruthy();
    }
  );
});
