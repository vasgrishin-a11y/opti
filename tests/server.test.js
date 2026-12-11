/**
 * Backend tests for SNP Optimizer Insight (server.js).
 * Run: node tests/server.test.js
 *
 * DB-слой инжектится фейком (createApp({connect})), живой Postgres не нужен.
 * Плюс live-тест негативных путей на реальном HTTP (недоступный хост).
 */
'use strict';
const assert = require('assert');
const {
  createApp,
  qi,
  mapColumns,
  suggestColumns,
  normalizeColumns,
  normalizeRow,
  normalizeConn,
  normalizeSchemas,
  normalizeSelection,
  friendlyPgError,
  HttpError,
  PG_DEFAULTS
} = require('../server.js');

let passed = 0;
function ok(cond, msg) {
  assert(cond, msg);
  passed++;
  console.log('  ✓', msg);
}
function eq(a, b, msg) {
  assert.deepStrictEqual(a, b, `${msg} | got ${JSON.stringify(a)} expected ${JSON.stringify(b)}`);
  passed++;
  console.log('  ✓', msg);
}
async function throwsAsync(fn, status, msg) {
  try {
    await fn();
  } catch (e) {
    assert(e instanceof HttpError, `${msg}: expected HttpError, got ${e && e.constructor && e.constructor.name}`);
    assert.strictEqual(e.status, status, `${msg}: status ${e.status} !== ${status} (${e.message})`);
    passed++;
    console.log('  ✓', msg);
    return e;
  }
  assert.fail(`${msg}: expected throw, got success`);
}
function throwsSync(fn, status, msg) {
  try {
    fn();
  } catch (e) {
    assert(e instanceof HttpError, `${msg}: expected HttpError`);
    assert.strictEqual(e.status, status, `${msg}: status ${e.status} !== ${status} (${e.message})`);
    passed++;
    console.log('  ✓', msg);
    return e;
  }
  assert.fail(`${msg}: expected throw, got success`);
}

/* ── Фейковый драйвер: canned-ответы по виду SQL, запись вызовов ── */
function makeFake(impl) {
  const calls = [];
  const api = {
    calls,
    mode: 'ok', // ok | auth | refused
    connect: async conn => {
      api.lastConn = conn;
      if (api.mode === 'auth') {
        const e = new Error('password authentication failed');
        e.code = '28P01';
        throw e;
      }
      if (api.mode === 'refused') {
        const e = new Error('connect ECONNREFUSED');
        e.code = 'ECONNREFUSED';
        throw e;
      }
      return {
        query: async (text, params) => {
          calls.push({ text, params });
          return impl(text, params || []);
        },
        close: async () => {}
      };
    }
  };
  return api;
}

const COLS_EN = ['runid', 'parameter', 'value', 'datasetid', 'configid'];
const COLS_RU = ['runid', 'Параметр', 'Значение', 'datasetid', 'configid'];

/** Стандартный фейк: 2 схемы (вторая с битыми столбцами), прогоны, строки. */
function standardFake() {
  return makeFake((text, params) => {
    if (text.includes('information_schema.tables')) {
      return { rows: [{ s: 'public', t: 'optimizer_status' }, { s: 'public_1', t: 'optimizer_status' }] };
    }
    if (text.includes('information_schema.columns')) {
      if (params[0] === 'public') return { rows: COLS_EN.map(c => ({ c })) };
      return { rows: [{ c: 'id' }, { c: 'data' }] }; // битая схема
    }
    if (text.includes('GROUP BY 1,2,3 ORDER BY')) {
      return { rows: [{ r: 20, d: 14, c: 300, n: 60 }, { r: 19, d: 14, c: 300, n: 60 }] };
    }
    if (text.includes('COUNT(*)::int AS n')) return { rows: [{ n: 120 }] };
    if (text.includes("MAX(") && text.includes("Start time")) {
      return { rows: [{ r: 20, d: 14, c: 300, s: '2026-05-14 10:00:00' }] };
    }
    if (text.includes(' AS _r,')) {
      // load: по одному набору строк на прогон из IN-списка
      const n = (params.length / 3) | 0;
      const rows = [];
      for (let i = 0; i < n; i++) {
        const [r, d, c] = [params[i * 3], params[i * 3 + 1], params[i * 3 + 2]];
        rows.push({ _r: r, _p: 'Solution', _v: 'OPTIMAL', _d: d, _c: c });
        rows.push({ _r: r, _p: 'Start time', _v: '2026-05-14 10:00:00', _d: d, _c: c });
      }
      return { rows };
    }
    throw new Error('Unexpected SQL in fake: ' + text.slice(0, 80));
  });
}

async function listen(app) {
  const srv = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = srv.address().port;
  return { srv, base: `http://127.0.0.1:${port}` };
}
async function post(base, p, body) {
  const res = await fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  let data = null;
  try {
    data = await res.json();
  } catch (e) { /* ignore */ }
  return { status: res.status, data };
}

const CONN = { host: 'h', port: 5432, database: 'd', user: 'u', password: 'p', ssl: 'off' };

(async () => {
  console.log('1. qi — квотирование идентификаторов');
  eq(qi('public'), '"public"', 'simple');
  eq(qi('we"ird'), '"we""ird"', 'double quote escaped');
  throwsSync(() => qi(''), 400, 'empty throws');
  throwsSync(() => qi('x'.repeat(200)), 400, 'too long throws');

  console.log('2. mapColumns — EN/RU/регистр/ошибки');
  eq(
    mapColumns(['RUNID', 'Parameter', 'Value', 'DatasetID', 'ConfigID']),
    { run: 'RUNID', param: 'Parameter', value: 'Value', ds: 'DatasetID', cfg: 'ConfigID' },
    'case-insensitive EN'
  );
  eq(
    mapColumns(COLS_RU),
    { run: 'runid', param: 'Параметр', value: 'Значение', ds: 'datasetid', cfg: 'configid' },
    'RU columns'
  );
  const missErr = throwsSync(() => mapColumns(['id', 'data'], 'Схема «s»'), 400, 'missing columns throws');
  ok(missErr.message.includes('Схема «s»') && missErr.message.includes('runid'), 'error mentions schema + columns');

  console.log('3. normalizeRow/cell');
  eq(
    normalizeRow({ _r: 19, _p: 'Solution', _v: null, _d: 14, _c: 300 }, 'public_1'),
    { runid: '19', 'Параметр': 'Solution', 'Значение': '', datasetid: '14', configid: '300', __schema: 'public_1' },
    'types stringified, NULL→empty, schema tagged'
  );

  console.log('4. normalizeConn/Schemas/Selection — валидация');
  eq(normalizeConn({ host: 'h', port: '5432', database: 'd', user: 'u' }).ssl, 'auto', 'ssl defaults to auto');
  throwsSync(() => normalizeConn({ host: '', port: 1, database: 'd', user: 'u' }), 400, 'empty host');
  throwsSync(() => normalizeConn({ host: 'h', port: 99999, database: 'd', user: 'u' }), 400, 'bad port');
  throwsSync(() => normalizeConn({ host: 'h', port: 1, database: 'd', user: '' }), 400, 'empty user');
  throwsSync(() => normalizeConn({ host: 'h', port: 1, database: 'd', user: 'u', ssl: 'x' }), 400, 'bad ssl mode');
  eq(normalizeSchemas(['public']), [{ schema: 'public', table: 'optimizer_status' }], 'string schema → default table');
  throwsSync(() => normalizeSchemas([]), 400, 'empty schemas');
  throwsSync(() => normalizeSelection([]), 400, 'empty selection');
  throwsSync(() => normalizeSelection([{ schema: 's' }]), 400, 'selection w/o runid');
  const sel1 = normalizeSelection([{ schema: 's', runid: 5, datasetid: null, configid: undefined }]);
  eq(sel1, [{ schema: 's', table: 'optimizer_status', runid: '5', datasetid: '', configid: '' }], 'selection coerced');

  console.log('5. friendlyPgError — коды → статусы');
  eq(friendlyPgError(Object.assign(new Error('x'), { code: '28P01' }), CONN).status, 401, '28P01→401');
  eq(friendlyPgError(Object.assign(new Error('x'), { code: '3D000' }), CONN).status, 400, '3D000→400');
  eq(friendlyPgError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), CONN).status, 502, 'refused→502');
  eq(friendlyPgError(Object.assign(new Error('x'), { code: 'ENOTFOUND' }), CONN).status, 502, 'dns→502');
  ok(
    friendlyPgError(Object.assign(new Error('The server does not support SSL connections')), CONN).status === 502,
    'ssl hint→502'
  );
  const tmo = friendlyPgError(new Error('timeout expired'), CONN);
  eq(tmo.status, 502, 'timeout text→502');
  ok(/время ожидания/.test(tmo.message), 'friendly timeout message');
  eq(friendlyPgError(new Error('password authentication failed'), CONN).status, 401, 'auth text→401');

  console.log('6. POST /api/pg/schemas (fake DB)');
  {
    const fake = standardFake();
    const { srv, base } = await listen(createApp({ connect: fake.connect }));
    try {
      const { status, data } = await post(base, '/api/pg/schemas', CONN);
      eq(status, 200, 'schemas 200');
      eq(data.schemas.length, 2, 'two schemas');
      eq(data.schemas[0].schema, 'public', 'first = public');
      ok(data.schemas[0].ok && data.schemas[0].rows === 120, 'public ok with row count');
      ok(!data.schemas[1].ok && /столбцы/.test(data.schemas[1].error), 'public_1 flagged with column error');
      eq(fake.lastConn, { ...CONN }, 'conn passed through');
      ok(fake.calls.some(c => c.text.includes('information_schema.tables')), 'discovery SQL issued');
      ok(
        fake.calls.some(c => c.text.includes('"public"."optimizer_status"')),
        'count uses quoted identifiers'
      );
      const bad = await post(base, '/api/pg/schemas', { host: '', port: 1, database: 'd', user: 'u' });
      eq(bad.status, 400, 'validation → 400 JSON');
      ok(bad.data && typeof bad.data.error === 'string', 'error payload');
    } finally {
      srv.close();
    }
  }

  console.log('6b. Диагностика лимита схем и схема за пределами 64');
  {
    const names = Array.from({ length: 65 }, (_, i) => `public_${4000 + i}`).concat('public_5006');
    const fake = makeFake(text => {
      if (text.includes('information_schema.tables')) return { rows: names.map(s => ({ s, t: 'optimizer_status' })) };
      if (text.includes('information_schema.columns')) return { rows: COLS_EN.map(c => ({ c })) };
      if (text.includes('COUNT(*)::int AS n')) return { rows: [{ n: 0 }] };
      throw new Error('Unexpected SQL: ' + text);
    });
    for (const limit of [64, 100]) {
      const { srv, base } = await listen(createApp({ connect: fake.connect, maxSchemas: limit }));
      try {
        const { status, data } = await post(base, '/api/pg/schemas', CONN);
        eq(status, 200, 'schema discovery succeeds');
        eq([data.totalFound, data.returned, data.maxSchemas, data.truncated],
          [66, Math.min(66, limit), limit, limit < 66], 'discovery metadata reflects limit');
        eq(data.schemas.some(s => s.schema === 'public_5006'), limit > 64, 'public_5006 respects limit');
        if (limit > 64) ok(data.schemas.find(s => s.schema === 'public_5006').rows === 0, 'empty table is listed');
        const health = await (await fetch(base + '/api/health')).json();
        eq(health.maxSchemas, limit, 'health shows actual limit');
        const rejected = await post(base, '/api/pg/runs', { ...CONN, schemas: Array(limit + 1).fill('public') });
        eq(rejected.status, 400, 'selection uses the same configured limit');
      } finally { srv.close(); }
    }
  }

  console.log('7. POST /api/pg/schemas — ошибка авторизации → 401');
  {
    const fake = standardFake();
    fake.mode = 'auth';
    const { srv, base } = await listen(createApp({ connect: fake.connect }));
    try {
      const { status, data } = await post(base, '/api/pg/schemas', CONN);
      eq(status, 401, 'auth → 401');
      ok(/логин или пароль/.test(data.error), 'friendly auth message');
      ok(data.error.includes('пользователя «u»'), 'в тексте назван логин — видно, что реально ушло в Postgres: ' + data.error);
    } finally {
      srv.close();
    }
  }

  console.log('8. POST /api/pg/runs — прогоны + Start time');
  {
    const fake = standardFake();
    const { srv, base } = await listen(createApp({ connect: fake.connect }));
    try {
      const { status, data } = await post(base, '/api/pg/runs', { ...CONN, schemas: ['public'] });
      eq(status, 200, 'runs 200');
      eq(data.runs.length, 2, 'two runs');
      eq(data.runs[0].runid, '20', 'runids stringified');
      eq(data.runs[0].startTime, '2026-05-14 10:00:00', 'startTime joined');
      eq(data.runs[1].startTime, '', 'missing startTime → empty');
      eq(data.truncated, false, 'not truncated');
      const bad = await post(base, '/api/pg/runs', { ...CONN, schemas: [{ schema: 'public_1' }] });
      eq(bad.status, 400, 'broken columns → 400');
      ok(/public_1/.test(bad.data.error), 'schema in message');
    } finally {
      srv.close();
    }
  }

  console.log('9. POST /api/pg/load — нормализация + группировка по схемам');
  {
    const fake = standardFake();
    const { srv, base } = await listen(createApp({ connect: fake.connect }));
    try {
      const selection = [
        { schema: 'public', runid: '19', datasetid: '14', configid: '300' },
        { schema: 'public', runid: '20', datasetid: '14', configid: '300' }
      ];
      const { status, data } = await post(base, '/api/pg/load', { ...CONN, selection });
      eq(status, 200, 'load 200');
      eq(data.rows.length, 4, '2 rows per run');
      eq(data.runs, 2, 'runs echoed');
      eq(data.schemas, ['public'], 'schemas echoed');
      eq(data.truncated, false, 'not truncated');
      ok(
        data.rows.every(r => r.__schema === 'public' && 'Параметр' in r && 'Значение' in r),
        'rows normalized with __schema'
      );
      const loadCalls = fake.calls.filter(c => c.text.includes(' AS _r,'));
      eq(loadCalls.length, 1, 'one SQL per schema+table');
      ok(loadCalls[0].text.includes('($1,$2,$3),($4,$5,$6)'), 'tuple IN placeholders');
      eq(loadCalls[0].params, ['19', '14', '300', '20', '14', '300'], 'params in order');
      ok(/LIMIT \d+/.test(loadCalls[0].text), 'LIMIT present');
    } finally {
      srv.close();
    }
  }

  console.log('10. Лимит строк + health/defaults/404');
  {
    const fake = makeFake(() => ({ rows: [] }));
    // подменяем impl для load: возвращаем больше лимита
    const big = makeFake((text, params) => {
      if (text.includes('information_schema.columns')) return { rows: COLS_EN.map(c => ({ c })) };
      const rows = [];
      for (let i = 0; i < 10; i++) rows.push({ _r: '1', _p: 'p' + i, _v: 'v', _d: '1', _c: '1' });
      return { rows };
    });
    const { MAX_ROWS } = require('../server.js');
    ok(Number.isInteger(MAX_ROWS) && MAX_ROWS > 1000, 'MAX_ROWS sane (' + MAX_ROWS + ')');
    const { srv, base } = await listen(createApp({ connect: big.connect }));
    try {
      const h = await (await fetch(base + '/api/health')).json();
      ok(h.ok === true, 'health ok');
      const d = await (await fetch(base + '/api/pg/defaults')).json();
      eq(d, PG_DEFAULTS, 'defaults match server constants');
      const idx = await fetch(base + '/');
      eq(idx.status, 200, '/ serves dashboard');
      const html = await idx.text();
      ok(html.includes('SNP Optimizer Insight') && html.includes('id="bPg"'), 'index.html has PG button');
      const nf = await fetch(base + '/nope');
      eq(nf.status, 404, 'unknown path → 404');
    } finally {
      srv.close();
    }
    void fake;
  }

  console.log('11. Live: реальный коннект к закрытому порту → 502 JSON');
  {
    const { srv, base } = await listen(createApp());
    try {
      const t0 = Date.now();
      const { status, data } = await post(base, '/api/pg/schemas', {
        host: '127.0.0.1', port: 1, database: 'd', user: 'u', password: 'p', ssl: 'off'
      });
      eq(status, 502, 'refused → 502');
      ok(/соединения/.test(data.error), 'friendly refused message: ' + data.error);
      ok(Date.now() - t0 < 20000, 'fails fast');
    } finally {
      srv.close();
    }
  }

  console.log('12. CORS — preflight 204 и заголовки на ответах');
  {
    const { srv, base } = await listen(createApp({ connect: makeFake(() => ({ rows: [] })).connect }));
    try {
      const pre = await fetch(base + '/api/pg/schemas', {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://localhost:5500',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'Content-Type'
        }
      });
      eq(pre.status, 204, 'preflight OPTIONS → 204');
      eq(pre.headers.get('access-control-allow-origin'), '*', 'Access-Control-Allow-Origin: *');
      ok(/POST/i.test(pre.headers.get('access-control-allow-methods') || ''), 'allow-methods включает POST');
      ok(/content-type/i.test(pre.headers.get('access-control-allow-headers') || ''), 'allow-headers включает Content-Type');
      const h = await fetch(base + '/api/health', { headers: { Origin: 'http://localhost:5500' } });
      eq(h.headers.get('access-control-allow-origin'), '*', 'GET /api/health — CORS-заголовок');
      const d = await fetch(base + '/api/pg/defaults', { headers: { Origin: 'null' } });
      eq(d.headers.get('access-control-allow-origin'), '*', 'GET /api/pg/defaults — CORS-заголовок (Origin: null, т.е. file://)');
    } finally {
      srv.close();
    }
  }

  console.log('13. Мэппинг столбцов — нестандартная таблица (status/message)');
  {
    // реальный случай: в схеме public_1841 нет Параметр/Значение —
    // имя параметра лежит в status, значение в message
    const REAL = ['status', 'runid', 'datasetid', 'message', 'update_date_time', 'configid', 'change_author', 'sys_id'];
    const sug = suggestColumns(REAL);
    eq(sug.missing, [], 'status/message определяются автоматически (запасной кандидат)');
    eq(sug.mapped.run, 'runid', 'runid найден');
    eq(sug.mapped.ds, 'datasetid', 'datasetid найден');
    eq(sug.mapped.param, 'status', 'имя параметра — status');
    eq(sug.mapped.value, 'message', 'значение — message');
    eq(
      mapColumns(REAL, 'Схема «public_1841»'),
      { run: 'runid', param: 'status', value: 'message', ds: 'datasetid', cfg: 'configid' },
      'без мэппинга схема сразу доступна — ручной мэппинг не нужен'
    );
    // status/message — запасные варианты: нормальные названия важнее
    eq(
      suggestColumns(['status', 'message', 'parameter', 'value', 'runid']).mapped,
      { run: 'runid', param: 'parameter', value: 'value', ds: null, cfg: null },
      'parameter/value выигрывают у status/message'
    );
    eq(
      suggestColumns(['статус', 'заметка', 'Параметр', 'Значение', 'runid']).mapped.param,
      'Параметр',
      'кириллические названия тоже важнее status/message'
    );
    // без status/message автоподбор обязательных полей по-прежнему не срабатывает
    const EXOTIC = ['state', 'runid', 'datasetid', 'note', 'update_date_time', 'configid'];
    eq(suggestColumns(EXOTIC).missing, ['param', 'value'], 'экзотические имена — только ручной мэппинг');
    throwsSync(() => mapColumns(EXOTIC, 'Схема «p»'), 400, 'без мэппинга → 400');
    const withMap = mapColumns(EXOTIC, 'Схема «public_1841»', { param: 'state', value: 'note' });
    eq(
      withMap,
      { run: 'runid', param: 'state', value: 'note', ds: 'datasetid', cfg: 'configid' },
      'пользовательский мэппинг побеждает автоподбор'
    );
    const bad = throwsSync(
      () => mapColumns(REAL, 'Схема «s»', { param: 'nope', value: 'message' }),
      400,
      'несуществующий столбец в мэппинге → 400'
    );
    ok(/nope/.test(bad.message), 'ошибка называет неизвестный столбец');
    eq(normalizeColumns(null), null, 'пустой мэппинг → null');
    eq(normalizeColumns({ param: '', value: '' }), null, 'мэппинг из пустых строк → null');
    eq(
      normalizeColumns({ param: 'status', value: 'message' }),
      { param: 'status', value: 'message' },
      'непереданные ключи не добавляются (останутся на автоподборе)'
    );
    eq(
      normalizeColumns({ param: 'status', value: 'message', ds: '', cfg: '' }),
      { param: 'status', value: 'message', ds: '', cfg: '' },
      'явно снятые ds/cfg сохраняются как пустые'
    );
    throwsSync(() => normalizeColumns('x'), 400, 'строка вместо объекта → 400');
    // необязательные ds/cfg: явно снятые пользователем
    eq(
      mapColumns(['runid', 'status', 'message'], '', { run: 'runid', param: 'status', value: 'message' }),
      { run: 'runid', param: 'status', value: 'message', ds: null, cfg: null },
      'таблица без datasetid/configid допустима'
    );
    throwsSync(
      () => mapColumns(['status', 'message'], '', { param: 'status', value: 'message' }),
      400,
      'без runid — обязательный столбец → 400'
    );
  }

  console.log('14. /api/pg/schemas — status/message авто-маппятся, экзотика помечается needsMapping');
  {
    const REAL = ['status', 'runid', 'datasetid', 'message', 'configid'];
    const EXOTIC = ['state', 'runid', 'datasetid', 'note', 'configid'];
    const fake = makeFake((text, params) => {
      if (text.includes('information_schema.tables')) {
        return { rows: [{ s: 'public_1841', t: 'optimizer_status' }, { s: 'public_zebra', t: 'optimizer_status' }] };
      }
      if (text.includes('information_schema.columns') && params[0] === 'public_1841') {
        return { rows: REAL.map(c => ({ c })) };
      }
      if (text.includes('information_schema.columns') && params[0] === 'public_zebra') {
        return { rows: EXOTIC.map(c => ({ c })) };
      }
      if (text.includes('COUNT(*)::int AS n')) return { rows: [{ n: 7 }] };
      throw new Error('unexpected: ' + text.slice(0, 60));
    });
    const { srv, base } = await listen(createApp({ connect: fake.connect }));
    try {
      const { status, data } = await post(base, '/api/pg/schemas', CONN);
      eq(status, 200, 'schemas 200 и для «странных» таблиц');
      const s0 = data.schemas[0];
      eq(s0.schema, 'public_1841', 'первая схема — status/message');
      ok(s0.ok === true && !s0.needsMapping && s0.error === null, 'status/message: доступна без ручного мэппинга');
      eq(s0.mapped.param, 'status', 'param → status');
      eq(s0.mapped.value, 'message', 'value → message');
      eq(s0.columns, REAL, 'столбцы возвращены');
      eq(s0.rows, 7, 'счётчик строк посчитан');
      const s1 = data.schemas[1];
      eq(s1.schema, 'public_zebra', 'вторая схема — экзотика');
      ok(s1.needsMapping === true, 'needsMapping выставлен, когда совсем нечего угадать');
      ok(/Мэппинг столбцов/.test(s1.error), 'подсказка про мэппинг в тексте ошибки: ' + s1.error);
      // с мэппингом экзотика становится доступной
      const withMap = await post(base, '/api/pg/schemas', { ...CONN, columns: { param: 'state', value: 'note' } });
      ok(withMap.data.schemas[1].ok === true, 'с мэппингом схема доступна');
      ok(!withMap.data.schemas[1].needsMapping, 'needsMapping снят');
    } finally {
      srv.close();
    }
  }

  console.log('15. /api/pg/runs и /api/pg/load с пользовательским мэппингом');
  {
    const REAL = ['status', 'runid', 'datasetid', 'message', 'configid'];
    const fake = makeFake((text, params) => {
      if (text.includes('information_schema.columns')) return { rows: REAL.map(c => ({ c })) };
      if (text.includes('GROUP BY') && text.includes('ORDER BY')) return { rows: [{ r: 5, d: 1, c: 2, n: 30 }] };
      if (text.includes('MAX(')) return { rows: [{ r: 5, d: 1, c: 2, s: '2026-06-01 09:00:00' }] };
      if (text.includes(' AS _r,')) return { rows: [{ _r: 5, _p: 'Solution', _v: 'OPTIMAL', _d: 1, _c: 2 }] };
      throw new Error('unexpected: ' + text.slice(0, 60));
    });
    const { srv, base } = await listen(createApp({ connect: fake.connect }));
    const columns = { run: 'runid', param: 'status', value: 'message', ds: 'datasetid', cfg: 'configid' };
    try {
      const r = await post(base, '/api/pg/runs', { ...CONN, schemas: ['public_1841'], columns });
      eq(r.status, 200, 'runs 200 с мэппингом');
      eq(r.data.runs[0].startTime, '2026-06-01 09:00:00', 'Start time читается из message');
      const sql = fake.calls.map(c => c.text).join('\n');
      ok(sql.includes('"status"') && sql.includes('"message"'), 'SQL использует замэпленные столбцы');
      const l = await post(base, '/api/pg/load', {
        ...CONN,
        selection: [{ schema: 'public_1841', runid: '5', datasetid: '1', configid: '2' }],
        columns
      });
      eq(l.status, 200, 'load 200 с мэппингом');
      eq(
        l.data.rows[0],
        { runid: '5', 'Параметр': 'Solution', 'Значение': 'OPTIMAL', datasetid: '1', configid: '2', __schema: 'public_1841' },
        'строки нормализованы к формату дашборда'
      );
      const bad = await post(base, '/api/pg/runs', {
        ...CONN,
        schemas: ['public_1841'],
        columns: { param: 'ghost', value: 'message' }
      });
      eq(bad.status, 400, 'неизвестный столбец в мэппинге → 400');
      ok(/ghost/.test(bad.data.error), 'ошибка называет столбец');
    } finally {
      srv.close();
    }
  }

  console.log('16. Таблица без datasetid/configid — прогон опознаётся по runid');
  {
    const MIN = ['runid', 'status', 'message'];
    const fake = makeFake((text, params) => {
      if (text.includes('information_schema.columns')) return { rows: MIN.map(c => ({ c })) };
      if (text.includes('GROUP BY') && text.includes('ORDER BY')) return { rows: [{ r: 9, d: '', c: '', n: 12 }] };
      if (text.includes('MAX(')) return { rows: [] };
      if (text.includes(' AS _r,')) return { rows: [{ _r: 9, _p: 'Solution', _v: 'OPTIMAL', _d: '', _c: '' }] };
      throw new Error('unexpected: ' + text.slice(0, 60));
    });
    const { srv, base } = await listen(createApp({ connect: fake.connect }));
    const columns = { run: 'runid', param: 'status', value: 'message', ds: '', cfg: '' };
    try {
      const r = await post(base, '/api/pg/runs', { ...CONN, schemas: ['public_2'], columns });
      eq(r.status, 200, 'runs 200 без datasetid/configid');
      eq(r.data.runs[0].datasetid, '', 'datasetid пустой');
      const grpSql = fake.calls.map(c => c.text).find(t => t.includes('GROUP BY') && t.includes('ORDER BY'));
      ok(/GROUP BY 1 /.test(grpSql), 'GROUP BY только по runid: ' + grpSql.slice(grpSql.indexOf('GROUP BY'), grpSql.indexOf('GROUP BY') + 20));
      const l = await post(base, '/api/pg/load', {
        ...CONN,
        selection: [{ schema: 'public_2', runid: '9' }],
        columns
      });
      eq(l.status, 200, 'load 200 без datasetid/configid');
      const loadCall = fake.calls.filter(c => c.text.includes(' AS _r,')).pop();
      eq(loadCall.params, ['9'], 'в IN уходит только runid');
      ok(loadCall.text.includes('IN (($1))') || /IN \(\(\$1\)\)/.test(loadCall.text), 'кортеж из одного столбца: ' + loadCall.text.slice(loadCall.text.indexOf('IN (')));
    } finally {
      srv.close();
    }
  }

  console.log('17. POST /api/pg/columns — столбцы + образцы строк для ручного мэппинга');
  {
    const REAL = ['status', 'runid', 'message'];
    const fake = makeFake((text) => {
      if (text.includes('information_schema.columns')) return { rows: REAL.map(c => ({ c })) };
      if (/SELECT \* FROM/.test(text)) return { rows: [{ status: 'Solution', runid: 5, message: 'OPTIMAL' }] };
      throw new Error('unexpected: ' + text.slice(0, 60));
    });
    const { srv, base } = await listen(createApp({ connect: fake.connect }));
    try {
      const { status, data } = await post(base, '/api/pg/columns', { ...CONN, schemas: ['public_1841'] });
      eq(status, 200, 'columns 200');
      eq(data.columns, REAL, 'список столбцов');
      eq(data.missing, [], 'status/message угадываются — ничего не пропущено');
      eq(data.suggested.param, 'status', 'param → status');
      eq(data.suggested.value, 'message', 'value → message');
      eq(data.sample, [{ status: 'Solution', runid: '5', message: 'OPTIMAL' }], 'образцы строк (значения строками)');
      ok(/LIMIT \d+/.test(fake.calls.map(c => c.text).join('')), 'образцы берутся с LIMIT');
    } finally {
      srv.close();
    }
  }

  console.log('\n' + '─'.repeat(40));
  console.log(`Result: ${passed} passed`);
})().catch(e => {
  console.error('\nFAILED:', e.stack || e.message);
  process.exit(1);
});
