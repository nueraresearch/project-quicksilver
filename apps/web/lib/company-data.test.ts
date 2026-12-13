import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { APP_NAVIGATION_DESTINATIONS } from './app-navigation.ts'
import { mayCarryConsoleToken } from './console-auth.ts'

const route = readFileSync(new URL('../app/api/entities/route.ts', import.meta.url), 'utf8')
const store = readFileSync(new URL('./native-entity-store.ts', import.meta.url), 'utf8')
const engine = readFileSync(new URL('../../../quicksilver/engine/entityDirectory.ts', import.meta.url), 'utf8')
const page = readFileSync(new URL('../app/entities/page.tsx', import.meta.url), 'utf8')

test('company directory is discoverable, native, read-only over HTTP, and exposes relationships', () => {
  assert.ok(APP_NAVIGATION_DESTINATIONS.some(({ href, label }) => href === '/entities' && label === 'Company data'))
  for (const field of ['department', 'reportsTo', 'capabilities', 'availability', 'riskProfile', 'costProfile']) {
    assert.ok(engine.includes(field), `entity directory should include ${field}`)
  }
  assert.match(route, /companyModelReads/)
  assert.match(store, /nativeEntityDirectory/)
  assert.match(engine, /ENTITY_KINDS/)
  // The directory route is a read: writes live on the host and the native store.
  assert.doesNotMatch(route, /getSanityClient|\*\[_type == "entity"\]|nativeEntityWrite|writeEntity/)
  assert.doesNotMatch(route + store, /getSanityClient\('write'\)|\.create\(|\.patch\(/)
  // No entity runtime module may grow a Sanity read, import or GROQ query back.
  for (const [name, source] of Object.entries({ route, store, engine, page })) {
    for (const forbidden of ['@sanity/client', 'getSanityClient', 'sanity-client', 'client.fetch(', '*[_type', '_type ==']) {
      assert.equal(source.includes(forbidden), false, `${name} holds no ${forbidden}`)
    }
  }
  // The page labels only the native source; another source is not rendered as native.
  assert.match(page, /body\.source === 'native' \? 'native' : null/)
  assert.doesNotMatch(page, /'sanity'/)
  assert.match(page, /href="\/content"/)
  assert.match(page, /Manage content records/)
  assert.equal(mayCarryConsoleToken('/api/content'), true)
  assert.equal(mayCarryConsoleToken('/api/content/qs_policies'), true)
  assert.equal(mayCarryConsoleToken('https://example.com/api/content'), false)
})

test('company directory console token is limited to its exact same-origin API path', () => {
  assert.equal(mayCarryConsoleToken('/api/entities'), true)
  assert.equal(mayCarryConsoleToken('/api/entities?all=true'), false)
  assert.equal(mayCarryConsoleToken('https://example.com/api/entities'), false)
})
