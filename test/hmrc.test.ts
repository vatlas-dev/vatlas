import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceTrace } from '../src/api/trace.js';
import { parseVatNumber } from '../src/vat/parse.js';

const TOKEN = JSON.stringify({ access_token: 'sandbox-token', scope: 'read:vat', expires_in: 14400 });

/** The sandbox's own example, as the documentation prints it. */
const LOOKUP = {
  target: {
    name: 'Credite Sberger Donal Inc.',
    vatNumber: '553557881',
    address: { line1: '131B Barton Hamlet', line2: 'SW97 5CK', postcode: 'SW97 5CK', countryCode: 'GB' },
  },
  processingDate: '2019-01-31T12:43:17+00:00',
};

const NOT_FOUND = JSON.stringify({ code: 'NOT_FOUND', message: 'targetVrn does not match a registered company' });

const callLog: Record<string, unknown>[] = [];

vi.mock('../src/db/prisma.js', () => ({
  getPrisma: () => ({
    sourceCallLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        callLog.push(data);
      },
    },
  }),
}));

interface Call {
  url: string;
  init: RequestInit | undefined;
}

/** Answers the token endpoint with a token and the lookup endpoint with `lookup()`. */
function stubFetch(lookup: () => Response): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (url.endsWith('/oauth/token')) return new Response(TOKEN, { status: 200 });
    return lookup();
  });
  return calls;
}

async function ask(vatNumber = 'GB553557881') {
  const { hmrc } = await import('../src/api/sources/live/gb-hmrc.js');
  return hmrc.fetch(parseVatNumber(vatNumber), { deadline: Date.now() + 20_000, trace: new SourceTrace() });
}

describe('HMRC Check a UK VAT number', () => {
  beforeEach(() => {
    callLog.length = 0;
    vi.resetModules();
    vi.stubEnv('HMRC_CLIENT_ID', 'client-id');
    vi.stubEnv('HMRC_CLIENT_SECRET', 'client-secret');
    vi.stubEnv('HMRC_ENVIRONMENT', 'sandbox');
    vi.stubEnv('HMRC_REQUESTER_VRN', '');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('asks for a read:vat token, then looks the number up with version 2', async () => {
    const calls = stubFetch(() => new Response(JSON.stringify(LOOKUP), { status: 200 }));

    await expect(ask()).resolves.toMatchObject({
      status: 'found',
      record: {
        vatNumber: 'GB553557881',
        name: 'Credite Sberger Donal Inc.',
        addressLine1: '131B Barton Hamlet',
        postalCode: 'SW97 5CK',
        addressCountry: 'GB',
        status: 'active',
      },
    });
    expect(calls[0]!.url).toBe('https://test-api.service.hmrc.gov.uk/oauth/token');
    expect(String(calls[0]!.init!.body)).toContain('scope=read%3Avat');
    expect(calls[1]!.url).toBe(
      'https://test-api.service.hmrc.gov.uk/organisations/vat/check-vat-number/lookup/553557881',
    );
    expect(calls[1]!.init!.headers).toMatchObject({
      accept: 'application/vnd.hmrc.2.0+json',
      authorization: 'Bearer sandbox-token',
    });
  });

  it('keeps the token for the next lookup', async () => {
    const calls = stubFetch(() => new Response(JSON.stringify(LOOKUP), { status: 200 }));

    const { hmrc } = await import('../src/api/sources/live/gb-hmrc.js');
    for (let i = 0; i < 2; i += 1) {
      await hmrc.fetch(parseVatNumber('GB553557881'), { deadline: Date.now() + 20_000, trace: new SourceTrace() });
    }
    expect(calls.filter((call) => call.url.endsWith('/oauth/token'))).toHaveLength(1);
  });

  it('reads a 404 as a miss', async () => {
    stubFetch(() => new Response(NOT_FOUND, { status: 404 }));

    await expect(ask()).resolves.toEqual({ status: 'not-found' });
  });

  it('asks the verified check with a requester, and returns its consultation number as proof', async () => {
    vi.stubEnv('HMRC_REQUESTER_VRN', '146295999727');
    const calls = stubFetch(
      () =>
        new Response(JSON.stringify({ ...LOOKUP, requester: '146295999727', consultationNumber: 'ypAeKRPlW' }), {
          status: 200,
        }),
    );

    await expect(ask()).resolves.toMatchObject({ status: 'found', proof: 'ypAeKRPlW' });
    expect(calls[1]!.url).toMatch(/\/lookup\/553557881\/146295999727$/);
  });

  it('does not call HMRC for a government department number it cannot look up', async () => {
    const calls = stubFetch(() => new Response(NOT_FOUND, { status: 404 }));

    await expect(ask('GBGD001')).resolves.toEqual({ status: 'not-found' });
    expect(calls).toHaveLength(0);
  });

  it('answers unavailable, and calls nothing, without credentials', async () => {
    vi.stubEnv('HMRC_CLIENT_SECRET', '');
    const calls = stubFetch(() => new Response(NOT_FOUND, { status: 404 }));

    await expect(ask()).resolves.toMatchObject({ status: 'unavailable', failure: { fault: 'SOURCE_NOT_CONFIGURED' } });
    expect(calls).toHaveLength(0);
  });
});
