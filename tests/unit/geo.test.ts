import { currencyFor } from '../../worker/index';
test('GB gets GBP', () => expect(currencyFor('GB')).toBe('GBP'));
test('ES and DE get EUR', () => { expect(currencyFor('ES')).toBe('EUR'); expect(currencyFor('DE')).toBe('EUR'); });
test('US and unknown get USD', () => { expect(currencyFor('US')).toBe('USD'); expect(currencyFor('XX')).toBe('USD'); });
