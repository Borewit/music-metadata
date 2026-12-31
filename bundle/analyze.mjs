// Builds each entry in this folder to a single minified file, as an application which ships one file does,
// and reports the sizes to Codecov Bundle Analysis. Without `--upload` nothing is sent.
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAndUploadReport } from '@codecov/bundle-analyzer';
import { build } from 'vite';

const bundles = ['core', 'core-read', 'parsers-browser', 'parsers-mpeg-flac-mp4', 'parsers-mpeg'];

const dirname = path.dirname(fileURLToPath(import.meta.url));
const upload = process.argv.includes('--upload');
// A pull request from a fork gets no OIDC token: Codecov accepts such an upload without a token
const useGitHubOIDC = Boolean(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);

await rm(path.join(dirname, 'dist'), { recursive: true, force: true });

for (const name of bundles) {
  const outDir = path.join(dirname, 'dist', name);
  await build({
    configFile: false,
    logLevel: 'warn',
    build: {
      outDir,
      minify: true,
      target: 'esnext',
      modulePreload: false,
      reportCompressedSize: false,
      rollupOptions: {
        input: path.join(dirname, `${name}.js`),
        preserveEntrySignatures: 'strict',
        output: { entryFileNames: '[name].js', codeSplitting: false }
      }
    }
  });
  const report = await createAndUploadReport(
    [outDir],
    {
      bundleName: `music-metadata-${name}`,
      dryRun: !upload,
      enableBundleAnalysis: true,
      gitService: 'github',
      oidc: { useGitHubOIDC },
      telemetry: false
    },
    {}
  );
  const { size, gzipSize } = JSON.parse(report).assets[0];
  console.log(`${name}: ${size} bytes, ${gzipSize} bytes gzip`);
}
