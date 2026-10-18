import { config } from '../../../config.js';
import { fetchJson, HttpPermanentError } from '../../../lib/http.js';
import { clamp } from '../../../lib/text.js';
import type { CompanyRecord } from '../../types.js';
import type { ParsedVat } from '../../../vat/parse.js';
import { LiveSource, type FetchContext, type LiveAnswer } from '../types.js';

/**
 * HMRC "Check a UK VAT number" API, version 2. The VAT register itself, for GB numbers.
 *
 * Version 1 was open and was removed on 17 February 2025. Version 2 needs an application on the
 * HMRC Developer Hub and an application-restricted OAuth token (client credentials, scope
 * `read:vat`). Without `HMRC_CLIENT_ID` / `HMRC_CLIENT_SECRET`, GB numbers answer `unavailable`:
 * VIES stopped answering for the United Kingdom at Brexit.
 *
 * With `HMRC_REQUESTER_VRN` the verified check is used and HMRC issues a consultation number, the
 * proof of the check, like VIES with a requester.
 */
export const SOURCE = 'HMRC';

const API_BASES = {
  sandbox: 'https://test-api.service.hmrc.gov.uk',
  production: 'https://api.service.hmrc.gov.uk',
} as const;

/** The version is chosen by this header. Without it the gateway answers 404. */
const ACCEPT = 'application/vnd.hmrc.2.0+json';

/** Refetch this long before the token expires, so a lookup never carries a dying token. */
const TOKEN_MARGIN_MS = 60_000;

/** True when credentials are configured. */
export function hmrcCredentials(): { clientId: string; clientSecret: string } | null {
  const { clientId, clientSecret } = config.sources.hmrc;
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

function apiBase(): string {
  return API_BASES[config.sources.hmrc.environment];
}

/** Missing lines are absent, not null. */
export interface HmrcAddress {
  line1?: string;
  line2?: string;
  line3?: string;
  line4?: string;
  line5?: string;
  postcode?: string;
  countryCode?: string;
}

export interface HmrcLookup {
  target?: { name?: string; vatNumber?: string; address?: HmrcAddress };
  /** Only on the verified check. */
  requester?: string;
  consultationNumber?: string;
  processingDate?: string;
}

/**
 * HMRC gives up to five free lines and no city field. The first line is the street and the last
 * one is taken as the city, although it is sometimes a county.
 */
export function mapUkLookup(lookup: HmrcLookup): CompanyRecord | null {
  const target = lookup.target;
  const vrn = target?.vatNumber?.replace(/[^0-9]/g, '');
  if (!target || !vrn) return null;

  const address = target.address ?? {};
  const lines = [address.line1, address.line2, address.line3, address.line4, address.line5]
    .map((line) => line?.trim())
    .filter((line): line is string => Boolean(line));
  const line1 = lines.shift() ?? null;
  const city = lines.pop() ?? null;

  return {
    vatNumber: `GB${vrn}`,
    // HMRC knows no company number, and the Companies House number is not derivable from the VRN.
    nationalId: vrn,
    name: target.name?.trim() ? clamp(target.name.trim(), 255) : null,
    legalForm: null,
    // HMRC only answers for numbers currently registered: a cancelled one is a 404.
    status: 'active',
    addressLine1: line1 === null ? null : clamp(line1, 255),
    addressLine2: lines.length > 0 ? clamp(lines.join(', '), 255) : null,
    postalCode: address.postcode?.trim() || null,
    city: city === null ? null : clamp(city, 128),
    addressCountry: address.countryCode?.trim().toUpperCase() || 'GB',
    companyLastUpdatedAt: null,
  };
}

/** The token and its expiry, kept for the process: it lasts four hours. */
let cachedToken: { value: string; expiresAt: number } | null = null;

/** Drops the cached token. For tests, and after HMRC refused it. */
export function forgetHmrcToken(): void {
  cachedToken = null;
}

/** Client credentials grant, form-encoded with the secret in the body as HMRC asks. */
async function accessToken(clientId: string, clientSecret: string, deadline: number): Promise<string> {
  if (cachedToken && cachedToken.expiresAt - TOKEN_MARGIN_MS > Date.now()) return cachedToken.value;

  const response = await fetch(`${apiBase()}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'client_credentials',
      scope: 'read:vat',
    }).toString(),
    signal: AbortSignal.timeout(Math.max(1, Math.min(15_000, deadline - Date.now()))),
  });

  if (!response.ok) {
    throw new Error(`HMRC token request failed: HTTP ${response.status} ${response.statusText}`);
  }
  const body = (await response.json()) as { access_token?: string; expires_in?: number };
  if (!body.access_token) throw new Error('HMRC token request returned no access_token');
  cachedToken = { value: body.access_token, expiresAt: Date.now() + (body.expires_in ?? 14_400) * 1000 };
  return body.access_token;
}

export class HmrcSource extends LiveSource {
  readonly id = SOURCE;
  readonly name = 'HMRC Check a UK VAT number';
  readonly countryCode = 'GB';
  /** Only the verified check issues a consultation number, and it needs our own VRN. */
  override readonly issuesProof = Boolean(config.sources.hmrc.requesterVrn);

  override get available(): boolean {
    return hmrcCredentials() !== null;
  }

  protected async query(vat: ParsedVat, context: FetchContext): Promise<LiveAnswer> {
    // Government departments (GD) and health authorities (HA) have no VRN the API accepts.
    if (!/^[0-9]{9}([0-9]{3})?$/.test(vat.nationalNumber)) return { status: 'not-found' };

    const { clientId, clientSecret } = hmrcCredentials()!;
    const token = await accessToken(clientId, clientSecret, context.deadline);
    const requester = config.sources.hmrc.requesterVrn;
    const path = `/organisations/vat/check-vat-number/lookup/${encodeURIComponent(vat.nationalNumber)}`;

    let lookup: HmrcLookup;
    try {
      lookup = await fetchJson<HmrcLookup>(`${apiBase()}${path}${requester ? `/${requester}` : ''}`, {
        timeoutMs: 15_000,
        retries: 2,
        deadline: context.deadline,
        headers: { accept: ACCEPT, authorization: `Bearer ${token}` },
      });
    } catch (error) {
      // A revoked or rotated secret: the next lookup asks for a new token instead of reusing it.
      if (error instanceof HttpPermanentError && error.status === 401) forgetHmrcToken();
      throw error;
    }

    const record = mapUkLookup(lookup);
    if (!record) return { status: 'not-found' };
    const checkedAt = lookup.processingDate ? new Date(lookup.processingDate) : new Date();
    return {
      status: 'found',
      record,
      checkedAt: Number.isNaN(checkedAt.getTime()) ? new Date() : checkedAt,
      ...(lookup.consultationNumber ? { proof: lookup.consultationNumber } : {}),
    };
  }
}

export const hmrc = new HmrcSource();
