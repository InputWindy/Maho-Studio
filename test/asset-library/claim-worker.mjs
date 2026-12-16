import { claimAssetWork } from '../../plugins/asset-library/reuse/claims.mjs';

const [path, control] = process.argv.slice(2);
process.once('message', () => process.send(claimAssetWork(path, JSON.parse(control)), () => process.disconnect()));
process.send('ready');
