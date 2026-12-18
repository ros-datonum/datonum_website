// ISO 3166-1 alpha-2 country codes: what the API accepts as a billing country and what the billing form offers.
// Pure (no DOM, no import.meta), so the API bundle can import it. Names come from Intl.DisplayNames in the browser.
const CODES =
  'AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ ' +
  'CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR ' +
  'GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP ' +
  'KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT ' +
  'MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW ' +
  'SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG ' +
  'UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW';

export const COUNTRY_CODES: readonly string[] = CODES.split(' ');
const SET = new Set(COUNTRY_CODES);

/**
 * Countries we do not sell to (owner's decision): Russia, Belarus, Iran, North Korea, Syria, Cuba. They stay valid codes, so the
 * API can name the refusal: the billing form leaves them out, a billing save with one is 400 `country_not_served`, and so are a
 * quote, an order, a quote's acceptance and a checkout for an account or order whose billing country is one of them.
 */
export const BLOCKED_COUNTRIES: readonly string[] = ['RU', 'BY', 'IR', 'KP', 'SY', 'CU'];
const BLOCKED = new Set(BLOCKED_COUNTRIES);
/** True for a country we do not sell to (BLOCKED_COUNTRIES); case and spaces are ignored. */
export const isBlockedCountry = (code: string): boolean => BLOCKED.has(code.trim().toUpperCase());

/** True for an upper-case ISO 3166-1 alpha-2 code. */
export const isCountryCode = (s: string): boolean => SET.has(s);

/** The English name of a country code (browser and Node have Intl.DisplayNames); the code itself if unknown. */
export function countryName(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}
