import { hmrc } from '../sources/live/gb-hmrc.js';
import { BaseCountryAdapter } from './types.js';

/**
 * Great Britain, from HMRC's VAT register. No VIES fallback: VIES stopped answering for GB at
 * Brexit, so without `HMRC_CLIENT_ID` / `HMRC_CLIENT_SECRET` this country answers `unavailable`.
 *
 * Northern Ireland keeps its own `XI` prefix and goes through VIES (see `xi.ts`).
 */
export const greatBritain = new BaseCountryAdapter({
  code: 'GB',
  name: 'United Kingdom',
  live: [hmrc],
  importNote:
    'HMRC publishes no bulk VAT register, and Companies House is no use here: its company number ' +
    'is not derivable from the VRN. The API answers one VRN at a time',
});
