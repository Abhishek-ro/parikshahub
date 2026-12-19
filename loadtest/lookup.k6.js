import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';

const BASE = __ENV.BASE_URL || 'http://localhost:3004';
const COUNT = Number(__ENV.COUNT || 900000);
const PEAK = Number(__ENV.PEAK_RPS || 600);
const SCALE = Number(__ENV.TIME_SCALE || 1);

function secs(n) {
  return `${Math.max(1, Math.round(n * SCALE))}s`;
}

const wrongAnswers = new Counter('wrong_answers');

http.setResponseCallback(http.expectedStatuses(200, 404));

export const options = {
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)'],
  scenarios: {
    lookups: {
      executor: 'ramping-arrival-rate',
      startRate: 20,
      timeUnit: '1s',
      preAllocatedVUs: 100,
      maxVUs: 1500,
      stages: [
        { target: 100, duration: secs(10) },
        { target: PEAK, duration: secs(20) },
        { target: PEAK, duration: secs(40) },
        { target: PEAK * 2, duration: secs(10) },
        { target: PEAK * 2, duration: secs(20) },
        { target: 0, duration: secs(10) },
      ],
    },
  },
  thresholds: {
    'http_req_duration{kind:valid}': ['p(95)<250'],
    http_req_failed: ['rate<0.001'],
    wrong_answers: ['count==0'],
  },
};

function roll(n) {
  return 'PH26' + String(n).padStart(7, '0');
}

function dob(n) {
  return new Date(Date.UTC(1995, 0, 1) + (n % 3650) * 86400000).toISOString().slice(0, 10);
}

export default function () {
  const n = 1 + Math.floor(Math.random() * COUNT);
  const pick = Math.random();
  if (pick < 0.9) {
    const res = http.get(`${BASE}/results/lookup?rollNo=${roll(n)}&dob=${dob(n)}`, { tags: { kind: 'valid', name: 'lookup' } });
    const ok = check(res, {
      'valid lookup answers 200': (r) => r.status === 200,
      'valid lookup returns the right rank': (r) => r.status === 200 && r.json('rank') === n && r.json('rollNo') === roll(n),
    });
    if (!ok) {
      wrongAnswers.add(1);
    }
  } else if (pick < 0.95) {
    const res = http.get(`${BASE}/results/lookup?rollNo=${roll(n)}&dob=${dob(n + 3651)}`, { tags: { kind: 'wrong_dob', name: 'lookup' } });
    if (!check(res, { 'wrong date of birth answers 404': (r) => r.status === 404 })) {
      wrongAnswers.add(1);
    }
  } else {
    const res = http.get(`${BASE}/results/lookup?rollNo=${roll(COUNT + n)}&dob=${dob(n)}`, { tags: { kind: 'unknown_roll', name: 'lookup' } });
    if (!check(res, { 'unknown roll number answers 404': (r) => r.status === 404 })) {
      wrongAnswers.add(1);
    }
  }
}

function ms(metric, key) {
  const v = metric && metric.values[key];
  return v === undefined ? 'n/a' : `${v.toFixed(1)} ms`;
}

export function handleSummary(data) {
  const m = data.metrics;
  const valid = m['http_req_duration{kind:valid}'];
  const total = m.http_reqs ? m.http_reqs.values.count : 0;
  const lines = [
    '',
    'result lookup load test',
    `  requests sent          ${total}`,
    `  average rate           ${m.http_reqs ? m.http_reqs.values.rate.toFixed(0) : 'n/a'} per second`,
    `  valid lookups  median  ${ms(valid, 'med')}   p95 ${ms(valid, 'p(95)')}   p99 ${ms(valid, 'p(99)')}   max ${ms(valid, 'max')}`,
    `  unexpected failures    ${m.http_req_failed ? (m.http_req_failed.values.rate * 100).toFixed(3) : 'n/a'} %`,
    `  wrong answers          ${m.wrong_answers ? m.wrong_answers.values.count : 0}`,
    `  dropped (no free VU)   ${m.dropped_iterations ? m.dropped_iterations.values.count : 0}`,
    '',
  ];
  return { stdout: lines.join('\n') };
}
