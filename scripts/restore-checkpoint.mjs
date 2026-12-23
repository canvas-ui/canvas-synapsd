import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [root, action] = process.argv.slice(2);
assert.ok(root && ['create', 'restore'].includes(action));
const creating = action === 'create';
const source = creating ? path.join(root, 'previous') : process.cwd();
const version = JSON.parse(await fs.readFile(path.join(source, 'package.json'), 'utf8')).version;
const { default: Db } = await import(pathToFileURL(path.join(source, 'src/index.js')));
const dbPath = path.join(root, creating ? 'original' : 'destination');
const checkpoint = path.join(root, 'checkpoint.json');
const note = title => ({ schema: 'data/schema/note', data: { title, content: title } });

async function withDb(run) {
    const db = new Db({ path: dbPath, backupOnOpen: false, backupOnClose: false, semantic: { enabled: false },
        defaultTrees: [{ name: 'directory', type: 'directory', settings: { linkContextRoot: false } }] });
    await db.start();
    try { await run(db); } finally { await db.shutdown(); }
}

if (creating) {
    await withDb(async db => {
        assert.equal(db.getDefaultContextTree(), null);
        const id = await db.put(note('pelican'), { paths: ['dir:/Family/Photos'] });
        await db.createTree('topics', 'context');
        await db.getTree('topics').insertPath('/Travel/Birds');
        await db.link(id, { context: { tree: 'topics', path: '/Wildlife/Birds' } });
        const backup = await db.createBackup();
        await fs.writeFile(checkpoint, JSON.stringify({ version, id, backupId: backup.id }));
    });
} else {
    const { default: DatabaseBackups } = await import('../src/backups/DatabaseBackups.js');
    const { version: previous, id, backupId } = JSON.parse(await fs.readFile(checkpoint, 'utf8'));
    assert.notEqual(previous, version, 'Expected a previous version. Check Git history and checkout depth.');
    console.log(`Restoring SynapsD ${previous} backup with ${version}`);
    await withDb(db => db.put(note('armadillo'), { paths: ['dir:/Later'] }));
    const backups = new DatabaseBackups(dbPath);
    await fs.cp(path.join(root, 'original', 'backup', backupId), path.join(backups.backupPath, backupId), { recursive: true });
    await backups.restore(backupId);
    await withDb(async db => {
        assert.equal((await db.get(id)).data.title, 'pelican');
        assert.deepEqual(await db.getDefaultDirectoryTree().memberIds('/Family/Photos'), [id]);
        assert.deepEqual(await db.getDefaultDirectoryTree().memberIds('/Family'), []);
        const topics = db.getTree('topics');
        assert.deepEqual(await db.listDocumentTreeMemberships(id, topics.id), ['/', '/Wildlife', '/Wildlife/Birds']);
        assert.deepEqual(await topics.memberIds('/Travel/Birds'), []);
        assert.deepEqual([...(await db.rank(null, 'pelican', { idsOnly: true }))], [id]);
        assert.deepEqual([...(await db.rank(null, 'armadillo', { idsOnly: true }))], []);
    });
}
