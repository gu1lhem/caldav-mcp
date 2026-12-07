// ── The documented `--allow-env` lists match the env names the code reads ──
// A compiled or `deno run` install with `--allow-env=<list>` crashes at startup on a name missing
// from the list, so every copy of the list must hold exactly the names the code reads.

import { OAUTH_ENV_VARS } from './env.ts'
import { assert, assertEquals } from '@std/assert'

const ROOT = new URL('./', import.meta.url)

/** The shipped source: the root and the folders `deno.jsonc` publishes, tests left out. */
const SOURCE_DIRS = ['', 'caldav/', 'tools/']

/** Every copy of the list; each file must hold at least one. */
const LIST_FILES = ['README.md', 'docs/clients.md', 'docs/self-hosting.md', 'Dockerfile']

/**
 * A literal env name, in any quote style, passed to any of the env readers the code uses, as first
 * or second argument.
 */
const ENV_READ =
  /\b(?:env\.get|readEnvVar|readOptionalEnvVar|optional)\(\s*(?:\w+\s*,\s*)?['"`]([A-Z][A-Z0-9_]*)['"`]/g

const ALLOW_ENV = /--allow-env=([A-Z0-9_,]+)/g

/** The env names the shipped code reads, sorted. */
async function namesReadByCode(): Promise<string[]> {
  const names = new Set<string>(OAUTH_ENV_VARS)
  for (const dir of SOURCE_DIRS) {
    for await (const entry of Deno.readDir(new URL(dir, ROOT))) {
      if (!entry.isFile || !entry.name.endsWith('.ts') || entry.name.endsWith('_test.ts')) continue
      const text = await Deno.readTextFile(new URL(dir + entry.name, ROOT))
      for (const [, name] of text.matchAll(ENV_READ)) names.add(name!)
    }
  }
  return [...names].sort()
}

/** Every `--allow-env=` list in `file`, each split into its names. */
async function allowEnvLists(file: string): Promise<string[][]> {
  const text = await Deno.readTextFile(new URL(file, ROOT))
  return [...text.matchAll(ALLOW_ENV)].map(([, list]) => list!.split(','))
}

Deno.test('the env names the code reads include the ones known today', async () => {
  // Guards the regex: a reader renamed out of its reach would shrink the list without this.
  const names = await namesReadByCode()
  for (const name of ['CALDAV_URL', 'CALDAV_PASSWORD', 'OAUTH_KV_PATH', 'PUBLIC_URL']) {
    assert(names.includes(name), `${name} not found in the source`)
  }
})

for (const file of LIST_FILES) {
  Deno.test(`every --allow-env list in ${file} names exactly the env names the code reads`, async () => {
    const lists = await allowEnvLists(file)
    assert(lists.length > 0, `${file} has no --allow-env list`)
    const expected = await namesReadByCode()
    for (const list of lists) assertEquals([...list].sort(), expected)
  })
}

Deno.test('every --allow-env list is written in the same order as the one in docs/clients.md', async () => {
  const [reference] = await allowEnvLists('docs/clients.md')
  for (const file of LIST_FILES) {
    for (const list of await allowEnvLists(file)) assertEquals(list, reference, file)
  }
})
