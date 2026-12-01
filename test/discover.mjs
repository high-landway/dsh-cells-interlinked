/**
 * Discovery tests: CIDR expansion and the unicast probe used on virtual LANs
 * that do not forward broadcast (Radmin and friends).
 *
 *   node test/discover.mjs
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createSocket } from 'node:dgram'

import { parseCidr, probeTargets } from '../peer/discover.mjs'

test('a CIDR block expands to its usable hosts', () => {
  assert.deepEqual(parseCidr('26.1.2.0/30'), ['26.1.2.1', '26.1.2.2'])
  assert.deepEqual(parseCidr('26.1.2.0/31'), ['26.1.2.0', '26.1.2.1'])
  assert.deepEqual(parseCidr('26.1.2.7'), ['26.1.2.7'])
  const slash24 = parseCidr('26.1.2.0/24')
  assert.equal(slash24.length, 254, 'network and broadcast addresses are skipped')
  assert.equal(slash24[0], '26.1.2.1')
  assert.equal(slash24[slash24.length - 1], '26.1.2.254')
})

test('a block that is too large or malformed is refused with a reason', () => {
  assert.throws(() => parseCidr('26.1.0.0/16'), /refusing to scan .* try a \/24 or smaller/)
  assert.throws(() => parseCidr('not-an-ip'), /not an IPv4 address/)
  assert.throws(() => parseCidr('26.1.2.0/33'), /not an IPv4 prefix/)
  assert.throws(() => parseCidr('26.1.2.256'), /not an IPv4 address/)
})

test('a unicast probe finds a hub that answers it', async () => {
  const beacon = {
    type: 'dsh-cells-interlinked',
    v: 1,
    instanceId: 'hub-test',
    name: 'test hub',
    host: 'fake',
    ip: '127.0.0.1',
    httpPort: 45871,
    discoveryPort: 45872,
    tools: ['cells_info'],
  }
  const hub = createSocket({ type: 'udp4' })
  await new Promise(resolve => hub.bind(0, '127.0.0.1', resolve))
  const port = hub.address().port
  hub.on('message', (buffer, remote) => {
    const text = buffer.toString('utf8', 0, 256)
    if (!text.includes('DSH_CELLS_INTERLINKED_DISCOVER')) return
    hub.send(Buffer.from(JSON.stringify(beacon), 'utf8'), remote.port, remote.address, () => {})
  })
  try {
    const hubs = await probeTargets({ hosts: ['127.0.0.1'], port, timeoutMs: 1500 })
    assert.equal(hubs.length, 1, 'exactly one hub answered')
    assert.equal(hubs[0].instanceId, 'hub-test')
    assert.equal(hubs[0].ip, '127.0.0.1')
    assert.equal(hubs[0].mcpUrl, 'http://127.0.0.1:45871/mcp', 'endpoints are rebuilt from the datagram source')
    assert.match(hubs[0].wellKnown, /\/\.well-known\/dsh-cells-interlinked$/)
  } finally {
    hub.close()
  }
})

test('probing an address with no hub returns an empty list instead of hanging', async () => {
  const hubs = await probeTargets({ hosts: ['127.0.0.1'], port: 1, timeoutMs: 400 })
  assert.deepEqual(hubs, [])
})
