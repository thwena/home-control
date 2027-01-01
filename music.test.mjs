import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createHomeAssistant } from './home-assistant.mjs';
import { upstream } from './http-client.mjs';

const office = 'media_player.office';
const group = 'media_player.whole_house';
const base = '/api/home_control/v1/';
const statePath = id => base + 'state/' + id;
const actionPath = (service, id) => base + 'action/media_player/' + service + '/' + id;
const playbackPath = id => base + 'music-playback/' + id;
const exclusivePath = id => base + 'music-exclusive/' + id;
const card = { kind: 'music', entity: group, wholeHouseEntity: group };
const play = { service: 'media_player.media_play' };

async function fixture(t, scenario = {}) {
  const states = { [office]: 'playing', [group]: 'idle', ...scenario.states };
  const calls = [];
  const exclusiveBodies = [];
  const server = createServer(async (req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith(base + 'music-exclusive/')) {
      let body = '';
      for await (const chunk of req) body += chunk;
      exclusiveBodies.push(JSON.parse(body));
      if (scenario.exclusiveMissing) { res.statusCode = 404; return res.end('{}'); }
      if (scenario.exclusiveFailure) { res.statusCode = 502; return res.end('{"error":"exclusive_stop_failed"}'); }
      if (!scenario.exclusive) return res.end('{"exclusive":false}');
      calls.push(req.url);
      return res.end('{"accepted":true}');
    }
    calls.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith(base + 'state/')) {
      const id = req.url.split('/').at(-1);
      if (scenario.readDenied && id === office) {
        res.statusCode = 403;
        return res.end('{}');
      }
      return res.end(JSON.stringify({ state: states[id], media: {
        controls: scenario.controls?.[id] ?? ['media_play', 'media_pause', 'media_stop'],
        ...(id === group && scenario.members ? { group_members: scenario.members } : {}),
      } }));
    }
    if (req.url === actionPath('media_pause', office)) {
      if (scenario.pauseDenied) { res.statusCode = 403; return res.end('{}'); }
      if (scenario.pauseFailure) {
        if (scenario.pauseActuallyWorked) states[office] = 'paused';
        else states[office] = 'unknown';
        res.statusCode = 502;
        return res.end(JSON.stringify({error: 'service_execution_failed', detail: 'secret provider error'}));
      }
      if (scenario.transitionDelay) setTimeout(() => { states[office] = 'paused'; }, scenario.transitionDelay);
      else states[office] = 'paused';
    }
    if (req.url === actionPath('media_stop', office)) states[office] = 'idle';
    if (req.url === actionPath('media_play', group) || req.url === playbackPath(group)) {
      if (scenario.playFailure) {
        res.statusCode = 502;
        return res.end(JSON.stringify({ error: 'service_execution_failed', detail: 'secret provider error' }));
      }
      if (scenario.playDelay) await delay(scenario.playDelay);
      states[group] = 'playing';
    }
    res.end('{"accepted":true}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + server.address().port;
  return { ha: createHomeAssistant({ HA_URL: url, HOME_CONTROL_HA_INTEGRATION_TOKEN: 'dummy' }, false), calls, states, url, exclusiveBodies };
}

test('active alternate is paused and its state confirmed before group playback', async t => {
  const { ha, calls, states } = await fixture(t, { transitionDelay: 450 });
  await ha.execute(card, play, {}, office);
  assert.equal(states[office], 'paused');
  assert.equal(states[group], 'playing');
  assert.equal(calls[0], statePath(office));
  assert.ok(calls.includes(actionPath('media_pause', office)));
  assert.ok(!calls.includes(actionPath('media_stop', office)));
  assert.ok(calls.filter(path => path === statePath(office)).length >= 3);
  assert.equal(calls.at(-1), actionPath('media_play', group));
});

test('paused alternate is left untouched', async t => {
  const { ha, calls } = await fixture(t, { states: { [office]: 'paused' } });
  await ha.execute(card, play, {}, office);
  assert.deepEqual(calls, [statePath(office), actionPath('media_play', group)]);
});

test('already active group does not pause its own reported member when starting library playback', async t => {
  const { ha, calls } = await fixture(t, { states: { [group]: 'playing' }, members: [office] });
  await ha.library(group, { operation: 'play', uri: 'library://track/42' }, office, true);
  assert.deepEqual(calls, [statePath(office), statePath(group), playbackPath(group)]);
});

test('legacy Stop grant remains usable if Pause is denied', async t => {
  const { ha, calls } = await fixture(t, { pauseDenied: true });
  await ha.execute(card, play, {}, office);
  assert.ok(calls.includes(actionPath('media_pause', office)));
  assert.ok(calls.includes(actionPath('media_stop', office)));
  assert.equal(calls.at(-1), actionPath('media_play', group));
});

test('unsupported Pause uses Stop, not an unsupported command', async t => {
  const { ha, calls } = await fixture(t, { controls: { [office]: ['media_stop'] } });
  await ha.execute(card, play, {}, office);
  assert.ok(!calls.includes(actionPath('media_pause', office)));
  assert.ok(calls.includes(actionPath('media_stop', office)));
});

test('failed handoff does not start target unless alternate independently confirms paused', async t => {
  const failed = await fixture(t, { pauseFailure: true });
  await assert.rejects(failed.ha.execute(card, play, {}, office), /media_player.media_pause on media_player.office/);
  assert.ok(!failed.calls.includes(actionPath('media_play', group)));
  const confirmed = await fixture(t, { pauseFailure: true, pauseActuallyWorked: true });
  await confirmed.ha.execute(card, play, {}, office);
  assert.equal(confirmed.calls.at(-1), actionPath('media_play', group));
});

test('state permission error prevents handoff without disclosing credentials', async t => {
  const { ha, calls } = await fixture(t, { readDenied: true });
  await assert.rejects(ha.execute(card, play, {}, office), /State read permission is missing/);
  assert.deepEqual(calls, [statePath(office)]);
});

test('HTTP 502 identifies the failed service, not permissions, and does not forward upstream exception text', async t => {
  const { ha } = await fixture(t, { playFailure: true, states: { [office]: 'idle' } });
  await assert.rejects(ha.execute(card, play, {}, office), error => {
    assert.equal(error.status, 502);
    assert.match(error.message, /media_player.media_play on media_player.whole_house/);
    assert.doesNotMatch(error.message, /secret provider error|Permissions is unavailable/);
    return true;
  });
});

test('music commands can complete after the old four-second deadline', async t => {
  const { ha, states } = await fixture(t, { playDelay: 4200, states: { [office]: 'idle' } });
  await ha.execute(card, play, {}, office);
  assert.equal(states[group], 'playing');
});

test('request timeout reports an unconfirmed command rather than a permission error', async t => {
  const { url } = await fixture(t, { playDelay: 100 });
  const request = upstream(url, 'dummy', 'Home Control Permissions', { logPath: true, timeoutMs: () => 20 });
  await assert.rejects(request(actionPath('media_play', group), {}), error => {
    assert.equal(error.status, 504);
    assert.match(error.message, /did not confirm the command/);
    return true;
  });
});

test('exclusive resume uses the broker and does not run legacy pair handoff', async t => {
  const { ha, calls, exclusiveBodies } = await fixture(t, { exclusive: true });
  await ha.execute(card, play, {}, office);
  assert.deepEqual(calls, [exclusivePath(group)]);
  assert.deepEqual(exclusiveBodies, [{ operation: 'resume' }]);
});

test('exclusive library and favorite use the same broker operation', async t => {
  const { ha, calls, exclusiveBodies } = await fixture(t, { exclusive: true });
  await ha.library(group, { operation: 'play', uri: 'library://track/42' }, office, true);
  await ha.execute(card, { service: 'media_player.play_media', mediaUri: 'library://track/43' }, {}, office);
  assert.deepEqual(calls, [exclusivePath(group), exclusivePath(group)]);
  assert.deepEqual(exclusiveBodies, [
    { operation: 'play', media_id: 'library://track/42', library: true },
    { operation: 'play', media_id: 'library://track/43', pre_roll: false },
  ]);
});

test('older broker route can fall back; an exclusive Stop failure never falls back', async t => {
  const old = await fixture(t, { exclusiveMissing: true, states: { [office]: 'idle' } });
  await old.ha.execute(card, play, {}, office);
  assert.deepEqual(old.calls, [statePath(office), actionPath('media_play', group)]);
  const failed = await fixture(t, { exclusiveFailure: true });
  await assert.rejects(failed.ha.execute(card, play, {}, office), /Could not stop other Music Assistant playback/);
  assert.deepEqual(failed.calls, []);
});
