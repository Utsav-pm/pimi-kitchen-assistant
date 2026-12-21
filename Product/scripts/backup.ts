import { loadEnvironment, privateDirectory, Settings } from '../src/config.ts';
import { createBackup, verifyBackup } from '../src/backup.ts';
import { backupDirectory } from '../src/local-database.ts';

process.umask(0o077);
loadEnvironment();
const settings = new Settings(privateDirectory());
try {
  if (process.argv[2] === 'create') {
    const result = await createBackup(settings.databaseUrl());
    console.log(JSON.stringify({ saved: true, directory: backupDirectory(), file: result.file, tableCounts: result.tableCounts }));
  } else if (process.argv[2] === 'verify') {
    console.log(JSON.stringify(await verifyBackup(settings.databaseUrl(), process.argv[3])));
  } else throw new Error('Choose create or verify. Verify uses a disposable database, never overwrites the live database.');
} catch (error) {
  console.error(error instanceof Error && !('code' in error) ? error.message : 'Backup command failed; no private database contents printed.');
  process.exitCode = 1;
}
