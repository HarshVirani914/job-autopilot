// Fake CV program with src/cv/main.ts's command line (`<command> applications/{app}
// [--json]`, run in the user data directory), for tests: it runs the fake script for
// the command from test/fixtures/resumes/cv/, which writes the real output files.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [command, ...rest] = process.argv.slice(2);
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'resumes', 'cv', `${command}.mjs`);
process.argv = [process.argv[0], script, ...rest];
await import(script);
