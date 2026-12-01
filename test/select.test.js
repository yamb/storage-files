import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { code, fixture, raw } from './helpers.js';

const instant = '2026-04-26T12:00:00.000000001Z';
const fields = ['id', 'uri', 'slug', 'title', 'status', 'createdAt', 'updatedAt', 'publishedAt'];

const published = (slug, tags, publishedAt = instant) =>
  raw(slug, { uri: `2026/04/${slug}`, status: 'published', tags, publishedAt });

async function seed(t) {
  const context = await fixture(t);
  const { blog, storage } = context;
  const ids = {};

  for (const [name, record] of Object.entries({
    A: published('alpha', ['svg', 'vector']),
    B: published('bravo', ['svg']),
    C: published('charlie', ['vector'], '2026-04-02T00:00:00Z'),
    D: raw('delta', { tags: ['svg'] }),
    E: published('echo', ['$svg', 'a"b'], '2026-04-01T00:00:00Z'),
    missing: raw('missing')
  })) {
    const saved = await storage.save(record);
    ids[name] = saved.id;
  }

  await storage.remove(ids.missing);
  await blog.sync();

  const names = async (source) => {
    const found = await Array.fromAsync(source, ({ id }) => id);
    return found.map((id) => Object.keys(ids).find((name) => ids[name] === id)).join('');
  };

  return { ...context, ids, names };
}

test('any, tags and ids select the same posts in traversal, count and selected rows', async (t) => {
  const { blog, ids, names } = await seed(t);
  const { A, C, D, missing } = ids;

  for (const [query, expected] of [
    [{ any: ['svg', 'vector', 'svg'] }, 'BAC'],
    [{ tags: ['svg', 'vector'] }, 'A'],
    [{ tags: ['svg'], any: ['vector'] }, 'A'],
    [{ any: ['$svg'] }, 'E'],
    [{ any: ['a"b'] }, 'E'],
    [{ any: ['SVG', '.*'] }, ''],
    [{ any: [] }, ''],
    [{}, 'BACE'],
    [{ ids: [C, missing, D, A, C] }, 'AC'],
    [{ ids: [missing, 'not-a-stored-id', '\ud800'] }, ''],
    [{ ids: [] }, ''],
    [{ ids: [A, C], any: ['svg'] }, 'A'],
    [{ ids: [A, C], tags: ['vector'], any: ['vector'] }, 'AC']
  ]) {
    const posts = blog.all({ status: 'published', ...query });

    assert.equal(await names(posts), expected);
    assert.equal(await names(posts.select('id')), expected);
    assert.equal(await posts.count(), expected.length);
  }

  const family = blog.all({ status: 'published', any: ['svg', 'vector'] });
  const [post] = await Array.fromAsync(family.offset(1).limit(1));
  assert.equal(post.id, A);
  assert.equal(post.text, raw('alpha').text);
});

test('selected rows agree with full posts in every order without reading bodies', async (t) => {
  const { blog, path, storage } = await seed(t);
  const expected = new Map();

  for (const order of ['publishedAt', '-publishedAt', 'createdAt', '-updatedAt', 'title']) {
    const posts = await Array.fromAsync(blog.all().order(order));
    expected.set(
      order,
      posts.map((post) =>
        fields
          .filter((field) => post[field] !== undefined)
          .map((field) => `${field}=${post[field]}`)
      )
    );
  }

  for await (const [id] of storage.entries()) {
    await writeFile(join(path, `${id}.md`), 'unreadable');
  }

  for (const [order, rows] of expected) {
    const selected = await Array.fromAsync(
      blog
        .all()
        .order(order)
        .select(...fields)
    );
    assert.deepEqual(
      selected.map((row) => Object.entries(row).map(([field, value]) => `${field}=${value}`)),
      rows
    );
  }

  const [row] = await Array.fromAsync(blog.published.select('uri', 'updatedAt'));
  assert.deepEqual(Object.keys(row), ['uri', 'updatedAt']);
  assert.equal(row.updatedAt.toString(), '2026-01-01T00:00:00.000000001Z');
});

test('selected rows follow writes, stay independent and stop with the generation', async (t) => {
  const { blog, storage, ids } = await seed(t);
  const selected = blog.all({ ids: [ids.A] }).select('uri', 'status');
  const [first] = await Array.fromAsync(selected);

  first.uri = 'changed';

  const post = await blog.find(ids.A);
  post.slug = 'renamed';
  await post.archive();

  assert.deepEqual(await Array.fromAsync(selected), [
    { uri: '2026/04/renamed', status: 'archived' }
  ]);

  const rows = storage.select({}, ['id'])[Symbol.asyncIterator]();
  await rows.next();
  await storage.close();
  await assert.rejects(rows.next(), code('YAMB_STORAGE_NOT_OPEN'));
  await storage.open();
});

test('storage rejects unknown fields and honors cancellation', async (t) => {
  const { storage } = await seed(t);

  for (const names of [undefined, [], ['text'], ['id', 'version'], 'id']) {
    assert.throws(() => storage.select({}, names), code('YAMB_QUERY_VALIDATION'));
  }

  const controller = new AbortController();
  const reason = { cancelled: true };
  const rows = storage.select({}, ['id'], { signal: controller.signal });

  await assert.rejects(
    async () => {
      for await (const _ of rows) {
        controller.abort(reason);
      }
    },
    (error) => error === reason
  );
});
