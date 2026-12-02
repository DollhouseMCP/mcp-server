import { describe, expect, it } from '@jest/globals';
import { usagePeriod } from '../../../src/billing/usagePeriod.js';
const start = new Date('2032-01-31T12:34:56.789Z');
const end = new Date('2033-01-31T12:34:56.789Z');
describe('monthly allowances within yearly Stripe periods', () => {
  it.each([
    ['2032-02-29T12:34:56.788Z', '2032-01-31T12:34:56.789Z', '2032-02-29T12:34:56.789Z'],
    ['2032-02-29T12:34:56.789Z', '2032-02-29T12:34:56.789Z', '2032-03-31T12:34:56.789Z'],
    ['2032-03-31T12:34:56.789Z', '2032-03-31T12:34:56.789Z', '2032-04-30T12:34:56.789Z'],
    ['2033-01-30T12:34:56.789Z', '2032-12-31T12:34:56.789Z', '2033-01-31T12:34:56.789Z'],
  ])('anchors %s without month-end or leap-day drift', (now, first, last) => {
    expect(usagePeriod(start, end, 'year', new Date(now))).toEqual({start:new Date(first),end:new Date(last)});
  });
  it('retains exact monthly Stripe boundaries and clamps the final partial yearly month', () => {
    expect(usagePeriod(start,end,'month',start)).toEqual({start,end});
    const partialEnd=new Date('2032-03-15T12:34:56.789Z');
    expect(usagePeriod(start,partialEnd,'year',new Date('2032-03-01'))).toEqual({start:new Date('2032-02-29T12:34:56.789Z'),end:partialEnd});
  });
  it('refuses dates outside the verified period', () => {
    expect(()=>usagePeriod(start,end,'year',new Date(start.getTime()-1))).toThrow();
    expect(()=>usagePeriod(start,end,'year',end)).toThrow();
  });
});
