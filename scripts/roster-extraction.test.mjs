import test from 'node:test';
import assert from 'node:assert/strict';

const { redactRosterText } = await import('../functions/_lib/rosterRedact.ts');
const { validateExtraction, layoversFromExtraction, tripsFromExtraction } = await import(
  '../functions/_lib/rosterSchema.ts'
);
const { extractPdfText, extractPdfPageImages, encodeRgbaPng } = await import('../functions/_lib/rosterPdf.ts');
const { extractRosterDuties } = await import('../functions/_lib/rosterLlm.ts');

/** Minimal one-page PDF with one text row per entry, top to bottom. */
function pdfWithRows(rows) {
  const stream = rows
    .map((row, index) => `BT /F1 10 Tf 40 ${760 - index * 14} Td (${row}) Tj ET`)
    .join('\n');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefAt = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF`;
  return Buffer.from(body, 'latin1');
}

const leg = (overrides) => ({
  type: 'flight',
  flight_number: 'SQ322',
  departure_airport: 'SIN',
  arrival_airport: 'LHR',
  arrival_city: 'London',
  scheduled_departure: '2026-10-03T23:30:00+08:00',
  scheduled_arrival: '2026-10-04T06:15:00+01:00',
  confidence: 0.95,
  ...overrides,
});

test('redaction removes people, keeps duty rows', () => {
  const { text, redactedLines } = redactRosterText(
    [
      'Name: TAN Mei Ling   Staff No 123456',
      '03OCT SQ322 SIN 2330 LHR 0615',
      'CP: LEE K  FO - ONG J',
      'Hotel: Park Plaza Westminster',
      'Contact +65 9123 4567 or crew@example.com',
      '05OCT SQ317 LHR 1100 SIN 0730+1',
    ].join('\n'),
  );

  assert.equal(redactedLines, 3);
  assert.match(text, /03OCT SQ322 SIN 2330 LHR 0615/);
  assert.match(text, /05OCT SQ317 LHR 1100 SIN 0730\+1/);
  assert.doesNotMatch(text, /TAN|123456|LEE|Park Plaza|9123|crew@example/);
});

test('validator keeps contract fields and drops malformed values', () => {
  const extraction = validateExtraction({
    home_base: 'sin',
    duties: [
      { ...leg({ flight_number: 'sq 322' }), crew_names: ['TAN'] },
      leg({ scheduled_departure: '2026-10-03 23:30', departure_airport: 'Singapore' }),
    ],
    warnings: ['Times assumed local'],
    passenger: 'dropped',
  });

  assert.equal(extraction.home_base, 'SIN');
  assert.equal(extraction.duties[0].flight_number, 'SQ322');
  assert.equal(extraction.duties[0].scheduled_departure, '2026-10-03T15:30:00.000Z');
  assert.equal('crew_names' in extraction.duties[0], false);
  assert.equal(extraction.duties[1].scheduled_departure, null);
  assert.equal(extraction.duties[1].departure_airport, null);
  assert.equal(validateExtraction({ nope: true }), null);
});

test('layovers come from consecutive legs away from base', () => {
  const extraction = validateExtraction({
    home_base: 'SIN',
    duties: [
      leg({}),
      leg({
        flight_number: 'SQ317',
        departure_airport: 'LHR',
        arrival_airport: 'SIN',
        arrival_city: 'Singapore',
        scheduled_departure: '2026-10-05T11:00:00+01:00',
        scheduled_arrival: '2026-10-06T07:30:00+08:00',
      }),
      leg({
        flight_number: 'SQ856',
        departure_airport: 'SIN',
        arrival_airport: 'HKG',
        arrival_city: 'Hong Kong',
        scheduled_departure: '2026-10-08T09:00:00+08:00',
        scheduled_arrival: '2026-10-08T12:50:00+08:00',
      }),
      leg({
        flight_number: 'SQ857',
        departure_airport: 'HKG',
        arrival_airport: 'SIN',
        scheduled_departure: '2026-10-08T14:10:00+08:00',
        scheduled_arrival: '2026-10-08T18:05:00+08:00',
      }),
      { ...leg({ type: 'off' }), flight_number: null },
    ],
    warnings: [],
  });

  const layovers = layoversFromExtraction(extraction);
  assert.equal(layovers.length, 1, 'HKG turnaround is too short to be a layover');
  assert.deepEqual(layovers[0], {
    flightNumber: 'SQ322',
    departureAirport: 'SIN',
    arrivalAirport: 'LHR',
    layoverCity: 'London',
    layoverStart: '2026-10-04T05:15:00.000Z',
    layoverEnd: '2026-10-05T10:00:00.000Z',
  });
});

test('legs are grouped into pairings that return to base', () => {
  const extraction = validateExtraction({
    home_base: 'SIN',
    duties: [
      leg({}),
      leg({
        flight_number: 'SQ317',
        departure_airport: 'LHR',
        arrival_airport: 'SIN',
        scheduled_departure: '2026-10-05T11:00:00+01:00',
        scheduled_arrival: '2026-10-06T07:30:00+08:00',
      }),
      leg({
        flight_number: 'SQ857',
        departure_airport: 'HKG',
        arrival_airport: 'SIN',
        scheduled_departure: '2026-10-08T14:10:00+08:00',
        scheduled_arrival: '2026-10-08T18:05:00+08:00',
        confidence: 0.5,
      }),
      leg({
        flight_number: 'SQ856',
        departure_airport: 'SIN',
        arrival_airport: 'HKG',
        scheduled_departure: '2026-10-08T09:00:00+08:00',
        scheduled_arrival: '2026-10-08T12:50:00+08:00',
      }),
      { ...leg({ type: 'standby' }), flight_number: null, departure_airport: null },
    ],
    warnings: [],
  });

  const { homeBase, trips, skippedDuties } = tripsFromExtraction(extraction);
  assert.equal(homeBase, 'SIN');
  assert.equal(skippedDuties, 1);
  assert.equal(trips.length, 2);

  assert.deepEqual(trips[0].legs.map((l) => l.flightNumber), ['SQ322', 'SQ317']);
  assert.equal(trips[0].legs[0].serviceDate, '2026-10-03', 'local departure date, not the UTC one');
  assert.equal(trips[0].legs[0].scheduledDeparture, '2026-10-03T15:30:00.000Z');
  assert.equal(trips[0].layovers.length, 1);
  assert.equal(trips[0].layovers[0].layoverCity, 'London');

  assert.deepEqual(trips[1].legs.map((l) => l.flightNumber), ['SQ856', 'SQ857']);
  assert.equal(trips[1].layovers.length, 0, 'same-day turnaround has no layover');
  assert.equal(trips[1].legs[1].lowConfidence, true);
});

test('a leg that lands before it departs is left out of trips', () => {
  const extraction = validateExtraction({
    home_base: 'SIN',
    duties: [leg({ scheduled_arrival: '2026-10-03T06:15:00+01:00' })],
    warnings: [],
  });
  const { trips, skippedDuties } = tripsFromExtraction(extraction);
  assert.equal(trips.length, 0);
  assert.equal(skippedDuties, 1);
});

test('a break in the route starts a new trip', () => {
  const extraction = validateExtraction({
    home_base: 'SIN',
    duties: [
      leg({}),
      leg({
        flight_number: 'SQ12',
        departure_airport: 'NRT',
        arrival_airport: 'SIN',
        scheduled_departure: '2026-10-07T10:00:00+09:00',
        scheduled_arrival: '2026-10-07T16:00:00+08:00',
      }),
    ],
    warnings: [],
  });
  const { trips } = tripsFromExtraction(extraction);
  assert.equal(trips.length, 2);
  assert.equal(trips[0].layovers.length, 0);
});

test('pdf text keeps one printed row per line', async () => {
  const { text, pages } = await extractPdfText(
    pdfWithRows(['Name: TAN Mei Ling', '03OCT SQ322 SIN 2330 LHR 0615', '05OCT SQ317 LHR 1100 SIN 0730']),
    20,
  );
  assert.equal(pages, 1);
  assert.deepEqual(text.split('\n'), [
    'Name: TAN Mei Ling',
    '03OCT SQ322 SIN 2330 LHR 0615',
    '05OCT SQ317 LHR 1100 SIN 0730',
  ]);
});

test('openrouter failures map to roster error codes', async (t) => {
  process.env.ROSTER_LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'or-test';
  process.env.ROSTER_LLM_MODELS = 'google/gemini-3.1-flash-lite';

  let rateLimitCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    rateLimitCalls += 1;
    return new Response('{}', { status: 429 });
  });
  await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }), { code: 'ROSTER_PARSER_BUSY' });
  assert.equal(rateLimitCalls, 1);

  t.mock.method(globalThis, 'fetch', async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: 'not json' } }] }), { status: 200 }),
  );
  await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }), { code: 'ROSTER_PARSE_INVALID' });

  process.env.OPENROUTER_API_KEY = '';
  await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }), { code: 'ROSTER_PARSER_UNAVAILABLE' });
});

test("quoted secrets work, and ROSTER_LLM_PROVIDER='none' turns roster reading off", async (t) => {
  process.env.ROSTER_LLM_PROVIDER = "'openrouter'";
  process.env.OPENROUTER_API_KEY = "'or-test'";
  process.env.ROSTER_LLM_MODELS = "'google/gemini-3.1-flash-lite,anthropic/claude-haiku-5.5'";
  let models;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    models = JSON.parse(init.body).models;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify({ home_base: null, duties: [leg({})], warnings: [] }) } }] }),
      { status: 200 },
    );
  });
  await extractRosterDuties({ kind: 'text', text: 'x' });
  assert.deepEqual(models, ['google/gemini-3.1-flash-lite', 'anthropic/claude-haiku-5.5']);

  process.env.ROSTER_LLM_PROVIDER = 'none';
  await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }), { code: 'ROSTER_PARSER_UNAVAILABLE' });
});

test('openrouter sends the model list and parses the reply', async (t) => {
  process.env.ROSTER_LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'or-test';
  process.env.ROSTER_LLM_MODELS = 'writer/free-text:free, vision/free-photo:free';
  let request;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    request = { url, init, body: JSON.parse(init.body) };
    return new Response(
      JSON.stringify({
        model: 'writer/free-text:free',
        choices: [{ message: { content: JSON.stringify({ home_base: 'SIN', duties: [leg({})], warnings: [] }) } }],
        usage: { prompt_tokens: 800, completion_tokens: 200 },
      }),
      { status: 200 },
    );
  });

  const result = await extractRosterDuties({ kind: 'text', text: '03OCT SQ322 SIN 2330 LHR 0615' });

  assert.equal(request.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(request.init.headers.authorization, 'Bearer or-test');
  assert.deepEqual(request.body.models, ['writer/free-text:free', 'vision/free-photo:free']);
  assert.equal(request.body.max_tokens, 12000);
  assert.equal(request.body.provider.data_collection, 'deny');
  assert.match(request.body.messages[0].content, /planning period/);
  assert.match(request.body.messages[0].content, /month after today/);
  assert.match(request.body.messages[1].content, /^Today's date: \d{4}-\d{2}-\d{2} \(the crew member's local date\)\n/);
  assert.match(request.body.messages[1].content, /planning period/);
  assert.match(request.body.messages[1].content, /--- ROSTER TEXT ---/);
  assert.equal(result.model, 'writer/free-text:free');
  assert.equal(result.extraction.duties[0].flight_number, 'SQ322');
  assert.equal(result.inputTokens, 800);
});

test('openrouter tries the next model once when the first reply is not a roster', async (t) => {
  process.env.ROSTER_LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'or-test';
  process.env.ROSTER_LLM_MODELS = 'first:free, second:free';
  const bodies = [];
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    calls += 1;
    const content = calls === 1 ? 'not json' : JSON.stringify({ home_base: null, duties: [leg({})], warnings: [] });
    return new Response(JSON.stringify({ model: 'second:free', choices: [{ message: { content } }] }), { status: 200 });
  });

  const result = await extractRosterDuties({ kind: 'text', text: 'x' });
  assert.equal(calls, 2);
  assert.deepEqual(bodies[1].models, ['second:free']);
  assert.equal(result.extraction.duties[0].flight_number, 'SQ322');
});

test('openrouter ignores a leftover ROSTER_LLM_MODEL', async (t) => {
  process.env.ROSTER_LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'or-test';
  process.env.ROSTER_LLM_MODEL = 'gemini-3.1-flash-lite';
  process.env.ROSTER_LLM_MODELS = 'writer/free-text:free';
  let models;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    models = JSON.parse(init.body).models;
    return new Response(
      JSON.stringify({
        model: 'writer/free-text:free',
        choices: [{ message: { content: JSON.stringify({ home_base: null, duties: [leg({})], warnings: [] }) } }],
      }),
      { status: 200 },
    );
  });

  await extractRosterDuties({ kind: 'text', text: 'x' });
  assert.deepEqual(models, ['writer/free-text:free']);
});

test('openrouter without a model list is unavailable', async () => {
  process.env.ROSTER_LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'or-test';
  process.env.ROSTER_LLM_MODEL = 'gemini-3.1-flash-lite';
  process.env.ROSTER_LLM_MODELS = '';
  process.env.GEMINI_API_KEY = 'test-key';
  await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }), { code: 'ROSTER_PARSER_UNAVAILABLE' });
});

test('a leftover ROSTER_LLM_PROVIDER value still uses OpenRouter', async (t) => {
  process.env.ROSTER_LLM_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'test-key';
  process.env.ROSTER_LLM_MODEL = 'gemini-3.1-flash-lite';
  process.env.OPENROUTER_API_KEY = 'or-test';
  process.env.ROSTER_LLM_MODELS = 'writer/free-text:free';
  let url = '';
  t.mock.method(globalThis, 'fetch', async (requestUrl, init) => {
    url = String(requestUrl);
    assert.equal(JSON.parse(init.body).models.includes('gemini-3.1-flash-lite'), false);
    return new Response(
      JSON.stringify({
        model: 'writer/free-text:free',
        choices: [{ message: { content: JSON.stringify({ home_base: null, duties: [leg({})], warnings: [] }) } }],
      }),
      { status: 200 },
    );
  });

  const result = await extractRosterDuties({ kind: 'text', text: 'x' });
  assert.equal(url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(result.model, 'writer/free-text:free');
});

test('openrouter rate limit is reported from a single request', async (t) => {
  process.env.ROSTER_LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'or-test';
  process.env.ROSTER_LLM_MODELS = 'first:free, second:free';
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { message: 'Provider returned error' } }), { status: 429 });
  });

  await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }), {
    code: 'ROSTER_PARSER_BUSY',
    message: 'OpenRouter rate limit reached: Provider returned error',
  });
  assert.equal(calls, 1);
});

test('openrouter payment refusal is a forwarded roster error', async (t) => {
  process.env.ROSTER_LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'or-test';
  process.env.ROSTER_LLM_MODELS = 'first:free';
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(JSON.stringify({ error: { message: 'Key not allowed to use this model', code: 403 } }), { status: 403 }),
  );
  await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }), {
    code: 'ROSTER_PARSER_UNAVAILABLE',
    statusCode: 422,
    message: 'OpenRouter refused the request (403): Key not allowed to use this model',
  });
});

test('openrouter error text that looks like a roster is not kept', async (t) => {
  process.env.ROSTER_LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'or-test';
  process.env.ROSTER_LLM_MODELS = 'first:free';
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(JSON.stringify({ error: { message: '03OCT SQ322 SIN\nLHR 0615' } }), { status: 403 }),
  );
  await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }), {
    code: 'ROSTER_PARSER_UNAVAILABLE',
    message: 'OpenRouter request failed with status 403',
  });
});

test('a model refused under provider terms falls through to the next model on its own', async (t) => {
  process.env.ROSTER_LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'or-test';
  process.env.ROSTER_LLM_MODELS = 'first/a,second/b,third/c';
  const sent = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const models = JSON.parse(init.body).models;
    sent.push(models);
    if (models[0] === 'first/a') {
      return new Response(
        JSON.stringify({
          error: {
            code: 403,
            message: 'The request is prohibited due to a violation of provider Terms Of Service.',
            metadata: { provider_name: 'Google', flagged_input: '03OCT SQ322' },
          },
        }),
        { status: 403 },
      );
    }
    return new Response(
      JSON.stringify({ model: models[0], choices: [{ message: { content: JSON.stringify({ home_base: null, duties: [leg({})], warnings: [] }) } }] }),
      { status: 200 },
    );
  });
  const result = await extractRosterDuties({ kind: 'text', text: 'x' });
  assert.deepEqual(sent, [['first/a', 'second/b', 'third/c'], ['second/b', 'third/c']]);
  assert.equal(result.model, 'second/b');
});

test('when every model refuses, the last refusal comes back with the provider for the log', async (t) => {
  process.env.ROSTER_LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'or-test';
  process.env.ROSTER_LLM_MODELS = 'first/a,second/b';
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1;
    return new Response(JSON.stringify({ error: { code: 403, message: 'Flagged', metadata: { provider_name: 'OpenAI' } } }), { status: 403 });
  });
  await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }), (error) => {
    assert.equal(error.code, 'ROSTER_PARSER_UNAVAILABLE');
    assert.equal(error.retryable, false);
    assert.equal(error.providerName, 'OpenAI');
    assert.equal(error.model, 'second/b');
    return true;
  });
  assert.equal(calls, 2);
});

test('an account refusal (401, 402) or a busy provider does not walk the model list', async (t) => {
  process.env.ROSTER_LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'or-test';
  process.env.ROSTER_LLM_MODELS = 'first/a,second/b';
  for (const status of [401, 402, 429, 503]) {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      calls += 1;
      return new Response('{}', { status });
    });
    await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }));
    assert.equal(calls, 1, `status ${status}`);
  }
});

// Retry policy: the function makes one attempt and says whether the app may try the same file again.
const useOpenRouter = () => {
  process.env.ROSTER_LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'or-test';
  process.env.ROSTER_LLM_MODELS = 'first:free';
};

for (const status of [408, 429, 500, 502, 503, 504]) {
  test(`openrouter ${status} is retryable, from a single request`, async (t) => {
    useOpenRouter();
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
      calls += 1;
      return new Response('{}', { status, headers: status === 503 ? { 'retry-after': '3' } : {} });
    });
    await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }), (error) => {
      assert.equal(error.retryable, true);
      assert.equal(error.statusCode, 422);
      assert.equal(error.providerStatus, status);
      if (status === 503) assert.equal(error.retryAfterSeconds, 3);
      return true;
    });
    assert.equal(calls, 1);
  });
}

for (const [status, code] of [
  [400, 'ROSTER_PARSER_UNAVAILABLE'],
  [401, 'ROSTER_PARSER_UNAVAILABLE'],
  [403, 'ROSTER_PARSER_UNAVAILABLE'],
  [413, 'ROSTER_FILE_TOO_LARGE'],
]) {
  test(`openrouter ${status} is not retryable`, async (t) => {
    useOpenRouter();
    t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status }));
    await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }), (error) => {
      assert.equal(error.code, code);
      assert.equal(error.retryable, false);
      return true;
    });
  });
}

test('an error object inside a 200 response is a retryable failure, not an empty extraction', async (t) => {
  useOpenRouter();
  t.mock.method(globalThis, 'fetch', async () =>
    new Response(JSON.stringify({ error: { code: 502, message: 'Upstream provider error' } }), { status: 200 }),
  );
  await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }), (error) => {
    assert.equal(error.retryable, true);
    assert.equal(error.providerStatus, 502);
    return true;
  });
});

test('a dropped connection is retryable', async (t) => {
  useOpenRouter();
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('fetch failed');
  });
  await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }), { code: 'ROSTER_PARSER_TIMEOUT', retryable: true });
});

const { itemsToLines } = await import('../functions/_lib/rosterPdf.ts');

test('pdf rows keep their columns apart', () => {
  // A table row: date, flight, from, dep, to, arr, each in its own column.
  const lines = itemsToLines([
    { str: '03OCT', x: 40, y: 700, width: 30 },
    { str: 'SQ322', x: 110, y: 700, width: 30 },
    { str: 'SIN', x: 180, y: 700, width: 18 },
    { str: '2330', x: 230, y: 700, width: 22 },
    { str: 'LHR', x: 290, y: 700, width: 18 },
    { str: '0615', x: 340, y: 700, width: 22 },
    // Words of one cell stay joined with a space; a word split in two stays one word.
    { str: 'Layover', x: 40, y: 680, width: 38 },
    { str: 'London', x: 81, y: 680, width: 32 },
    { str: 'Heath', x: 140, y: 680, width: 25 },
    { str: 'row', x: 165, y: 680, width: 16 },
  ]);
  assert.deepEqual(lines, ['03OCT | SQ322 | SIN | 2330 | LHR | 0615', 'Layover London | Heathrow']);
});

test('a hotel on a flight row loses only the hotel; people still lose the whole line', () => {
  const { text, redactedLines } = redactRosterText(
    [
      '05OCT | LHR | 0615 | Hotel Park Plaza Westminster | 1100',
      '06OCT SQ317 LHR 1100 SIN 0730 Hotel Marriott Changi',
      'Hotel: Park Plaza Westminster',
      '07OCT | SQ318 | SIN | 0900 | Captain TAN J',
      'TAN MEI LING | Staff No 123456 | 08OCT SQ322 2330',
    ].join('\n'),
  );
  const lines = text.split('\n');
  assert.equal(lines[0], '05OCT | LHR | 0615 | [redacted] | 1100');
  assert.equal(lines[1], '06OCT SQ317 LHR 1100 SIN 0730 [redacted]');
  assert.equal(lines[2], '[redacted]');
  assert.equal(lines[3], '[redacted]');
  assert.equal(lines[4], '[redacted]');
  assert.equal(redactedLines, 5);
  assert.doesNotMatch(text, /Park Plaza|Marriott|TAN|123456/);
});

test('a text-only pdf has no embedded page image', async () => {
  const images = await extractPdfPageImages(
    pdfWithRows(['03OCT SQ322 SIN 2330 LHR 0615']),
    2,
  );
  assert.deepEqual(images, []);
});

test('rgba pixels encode as a png', () => {
  const png = encodeRgbaPng({
    data: Uint8Array.of(255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 0, 0, 0, 255),
    width: 2,
    height: 2,
  });
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});

test('openrouter sends roster page images in order', async (t) => {
  process.env.ROSTER_LLM_PROVIDER = 'openrouter';
  process.env.OPENROUTER_API_KEY = 'or-test';
  process.env.ROSTER_LLM_MODELS = 'vision/free-photo:free';
  let content;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    content = JSON.parse(init.body).messages[1].content;
    return new Response(
      JSON.stringify({
        model: 'vision/free-photo:free',
        choices: [{ message: { content: JSON.stringify({ home_base: null, duties: [leg({})], warnings: [] }) } }],
      }),
      { status: 200 },
    );
  });

  await extractRosterDuties({
    kind: 'images',
    images: [
      { mimeType: 'image/png', bytes: Buffer.from('page-1') },
      { mimeType: 'image/png', bytes: Buffer.from('page-2') },
    ],
  });

  assert.equal(content[0].type, 'text');
  assert.match(content[0].text, /page images/);
  assert.equal(content[1].image_url.url, `data:image/png;base64,${Buffer.from('page-1').toString('base64')}`);
  assert.equal(content[2].image_url.url, `data:image/png;base64,${Buffer.from('page-2').toString('base64')}`);
});

// Roster period: found on the server, given to the model, checked against its dates.
const { detectRosterPeriod, applyRosterPeriod, localDate } = await import('../functions/_lib/rosterPeriod.ts');
const { readRoster } = await import('../functions/_lib/rosterReader.ts');

test('the roster period is read from labels, ranges and month headings', () => {
  const today = '2026-11-20';
  const period = (text, at = today) => {
    const found = detectRosterPeriod(text, at);
    return found && `${found.start}..${found.end} ${found.source}`;
  };
  assert.equal(period('CREW ROSTER\nPlanning period 01DEC26 - 31DEC26\n03DEC SQ322 SIN 2330 LHR 0615'), '2026-12-01..2026-12-31 label');
  assert.equal(period('Bid period: 01-DEC-2026 to 31-DEC-2026'), '2026-12-01..2026-12-31 label');
  // The value on the row after the label, and a bid period across two months.
  assert.equal(period('Roster Period\n28NOV - 27DEC\n29NOV SQ322 SIN 2330 LHR 0615'), '2026-11-28..2026-12-27 label');
  assert.equal(period('Roster for DEC 2026'), '2026-12-01..2026-12-31 label');
  // No year printed: January read in December is next year.
  assert.equal(period('Roster period: JAN', '2026-12-10'), '2027-01-01..2027-01-31 label');
  assert.equal(period('Schedule\n2026-12-01 to 2026-12-31'), '2026-12-01..2026-12-31 range');
  assert.equal(period('December 2026\n03 | SQ322 | SIN | LHR'), '2026-12-01..2026-12-31 heading');
  // A leg row is not a period, and a time after the month is not a year.
  assert.equal(period('03DEC - 04DEC SQ322 SIN 2330 LHR 0615'), null);
  assert.equal(period('03DEC 2030 SQ322 SIN LHR'), null);
});

test("today is the crew member's local date, not the UTC one", () => {
  const justAfterMidnightInSingapore = new Date('2026-11-30T17:00:00Z');
  assert.equal(localDate(justAfterMidnightInSingapore, 'Asia/Singapore'), '2026-12-01');
  assert.equal(localDate(justAfterMidnightInSingapore, null), '2026-11-30');
  assert.equal(localDate(justAfterMidnightInSingapore, 'Not/AZone'), '2026-11-30');
});

test('legs dated in the wrong month move into the period; carry days are only flagged', () => {
  const extraction = validateExtraction({
    home_base: 'SIN',
    duties: [
      leg({ scheduled_departure: '2026-11-03T23:30:00+08:00', scheduled_arrival: '2026-11-04T06:15:00+00:00' }),
      leg({ flight_number: 'SQ318', scheduled_departure: '2026-11-30T23:30:00+08:00', scheduled_arrival: '2026-12-01T06:15:00+00:00' }),
      leg({ flight_number: 'SQ317', scheduled_departure: '2026-12-10T11:00:00+00:00', scheduled_arrival: '2026-12-11T07:30:00+08:00' }),
    ],
    warnings: [],
  });
  const { extraction: checked, moved, flagged } = applyRosterPeriod(extraction, { start: '2026-12-01', end: '2026-12-31', source: 'label' });
  assert.equal(moved, 1);
  assert.equal(flagged, 1);
  const [wrongMonth, carryIn, inside] = checked.duties;
  assert.equal(wrongMonth.departure_local_date, '2026-12-03');
  assert.equal(wrongMonth.scheduled_departure, '2026-12-03T15:30:00.000Z');
  assert.equal(wrongMonth.scheduled_arrival, '2026-12-04T06:15:00.000Z');
  assert.ok(wrongMonth.confidence < 0.8);
  assert.equal(carryIn.departure_local_date, '2026-11-30');
  assert.ok(carryIn.confidence < 0.8);
  assert.deepEqual(inside, extraction.duties[2]);
  assert.equal(checked.warnings.length, 2);
});

const decemberRoster = () =>
  pdfWithRows([
    'Planning period 01DEC26 - 31DEC26',
    ...Array.from({ length: 10 }, (_, index) => `${String(index * 3 + 1).padStart(2, '0')}DEC SQ322 SIN 2330 LHR 0615`),
  ]);
const replyWith = (duties) =>
  new Response(JSON.stringify({ model: 'm/one', choices: [{ message: { content: JSON.stringify({ home_base: 'SIN', duties, warnings: [] }) } }] }), {
    status: 200,
  });
const routeOf = (init) => {
  const content = JSON.parse(init.body).messages[1].content;
  return typeof content === 'string' ? 'text' : content.some((part) => part.type === 'file') ? 'file' : 'images';
};

test('a PDF goes as the file first, and an empty read falls through to the text', async (t) => {
  useOpenRouter();
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const route = routeOf(init);
    seen.push({ route, body: JSON.parse(init.body) });
    return replyWith(route === 'file' ? [] : [leg({ scheduled_departure: '2026-12-03T23:30:00+08:00', scheduled_arrival: '2026-12-04T06:15:00+00:00' })]);
  });
  const read = await readRoster(decemberRoster(), 'application/pdf', { allowRawFiles: true, today: '2026-11-20' });
  assert.deepEqual(read.attempts, ['file', 'text']);
  assert.equal(read.route, 'text');
  assert.equal(read.period.start, '2026-12-01');
  // Both requests carry the crew member's date and the period found in the text.
  for (const { body } of seen) {
    const prompt = JSON.stringify(body.messages[1].content);
    assert.match(prompt, /Today's date: 2026-11-20/);
    assert.match(prompt, /Roster period printed on this roster: 2026-12-01 to 2026-12-31/);
  }
});

test('a refused file read falls through to the redacted text', async (t) => {
  useOpenRouter();
  t.mock.method(globalThis, 'fetch', async (_url, init) =>
    routeOf(init) === 'file'
      ? new Response(JSON.stringify({ error: { code: 403, message: 'Flagged' } }), { status: 403 })
      : replyWith([leg({ scheduled_departure: '2026-12-03T23:30:00+08:00', scheduled_arrival: '2026-12-04T06:15:00+00:00' })]),
  );
  const read = await readRoster(decemberRoster(), 'application/pdf', { allowRawFiles: true, today: '2026-11-20' });
  assert.deepEqual(read.attempts, ['file', 'text']);
});

test('without raw files the PDF goes as text, and a month the model got wrong is corrected', async (t) => {
  useOpenRouter();
  const routes = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    routes.push(routeOf(init));
    return replyWith([leg({ scheduled_departure: '2026-11-03T23:30:00+08:00', scheduled_arrival: '2026-11-04T06:15:00+00:00' })]);
  });
  const read = await readRoster(decemberRoster(), 'application/pdf', { allowRawFiles: false, today: '2026-11-20' });
  assert.deepEqual(routes, ['text']);
  assert.equal(read.periodMoved, 1);
  assert.equal(read.result.extraction.duties[0].departure_local_date, '2026-12-03');
});

/** A 200 whose body sends a keep-alive and then never finishes, as OpenRouter does while a model is still writing. */
const stalledReply = (init) => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('\n '));
      init.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
    },
  });
  return new Response(body, { status: 200 });
};

test('a reply that stalls after its headers still times out', async (t) => {
  useOpenRouter();
  process.env.ROSTER_LLM_ATTEMPT_TIMEOUT_MS = '50';
  t.after(() => delete process.env.ROSTER_LLM_ATTEMPT_TIMEOUT_MS);
  t.mock.method(globalThis, 'fetch', async (_url, init) => stalledReply(init));
  await assert.rejects(extractRosterDuties({ kind: 'text', text: 'x' }), { code: 'ROSTER_PARSER_TIMEOUT', retryable: true });
});

test('a file read that runs out of time falls through to the text', async (t) => {
  useOpenRouter();
  process.env.ROSTER_LLM_ATTEMPT_TIMEOUT_MS = '50';
  t.after(() => delete process.env.ROSTER_LLM_ATTEMPT_TIMEOUT_MS);
  t.mock.method(globalThis, 'fetch', async (_url, init) =>
    routeOf(init) === 'file'
      ? stalledReply(init)
      : replyWith([leg({ scheduled_departure: '2026-12-03T23:30:00+08:00', scheduled_arrival: '2026-12-04T06:15:00+00:00' })]),
  );
  const read = await readRoster(decemberRoster(), 'application/pdf', { allowRawFiles: true, today: '2026-11-20' });
  assert.deepEqual(read.attempts, ['file', 'text']);
  assert.equal(read.route, 'text');
});

const { textGroups } = await import('../functions/_lib/rosterReader.ts');
const { ROSTER_EXTRACTION_SCHEMA } = await import('../functions/_lib/rosterSchema.ts');

test('requests keep thinking low, prefer fast hosts, and do not ask the model for city names', async (t) => {
  useOpenRouter();
  let body;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    body = JSON.parse(init.body);
    return replyWith([leg({})]);
  });
  await extractRosterDuties({ kind: 'text', text: 'x' });
  assert.deepEqual(body.reasoning, { effort: 'low', exclude: true });
  assert.deepEqual(body.provider, { data_collection: 'deny', sort: 'throughput' });
  assert.equal('arrival_city' in ROSTER_EXTRACTION_SCHEMA.properties.duties.items.properties, false);
  assert.equal(ROSTER_EXTRACTION_SCHEMA.properties.duties.items.required.includes('arrival_city'), false);
});

test('the file and text reads race; the first with flights wins and the other is cancelled', async (t) => {
  useOpenRouter();
  let fileCancelled = false;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    if (routeOf(init) === 'file') {
      init.signal.addEventListener('abort', () => (fileCancelled = true));
      return stalledReply(init);
    }
    return replyWith([leg({ scheduled_departure: '2026-12-03T23:30:00+08:00', scheduled_arrival: '2026-12-04T06:15:00+00:00' })]);
  });
  const startedAt = Date.now();
  const read = await readRoster(decemberRoster(), 'application/pdf', { allowRawFiles: true, today: '2026-11-20' });
  assert.equal(read.route, 'text');
  assert.deepEqual(read.attempts, ['file', 'text']);
  assert.ok(Date.now() - startedAt < 2_000, 'did not wait for the slow file read');
  assert.equal(fileCancelled, true);
});

test('long rosters go as at most four page groups, each later group carrying the page 1 header', () => {
  const pages = Array.from({ length: 6 }, (_, index) => (index === 0 ? 'ROSTER DEC 2026\nPlanning period 01DEC26 - 31DEC26\n01DEC SQ322' : `${index + 1}DEC SQ32${index}`));
  const groups = textGroups(pages);
  assert.equal(groups.length, 3);
  assert.ok(groups[0].startsWith('ROSTER DEC 2026'));
  assert.ok(groups[1].startsWith('ROSTER DEC 2026\nPlanning period 01DEC26 - 31DEC26'));
  assert.match(groups[1], /\[roster continues\]\n3DEC SQ322\n\n4DEC SQ323/);
  assert.deepEqual(textGroups(['only page']), ['only page']);
});

test('when neither read finds flights, a timeout wins over a refusal so the app retries', async (t) => {
  useOpenRouter();
  process.env.ROSTER_LLM_ATTEMPT_TIMEOUT_MS = '50';
  t.after(() => delete process.env.ROSTER_LLM_ATTEMPT_TIMEOUT_MS);
  t.mock.method(globalThis, 'fetch', async (_url, init) =>
    routeOf(init) === 'file' ? new Response(JSON.stringify({ error: { code: 403, message: 'Flagged' } }), { status: 403 }) : stalledReply(init),
  );
  await assert.rejects(readRoster(decemberRoster(), 'application/pdf', { allowRawFiles: true, today: '2026-11-20', routes: ['file', 'text'] }), {
    code: 'ROSTER_PARSER_TIMEOUT',
    retryable: true,
  });
});
