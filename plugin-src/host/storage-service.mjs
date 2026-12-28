import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createLocalStorage, createOperatorStorage } from '../../src/channels/shared/document-storage.mjs';
import { createOpenDALRuntime } from './opendal-runtime.mjs';

function fields(value, names) {
  return value && Object.keys(value).length === names.length && names.every(name =>
    Object.hasOwn(value, name) && typeof value[name] === 'string' && value[name].trim());
}

function settings(config, credentials) {
  if (!fields(config, ['provider', 'bucket', 'endpoint', 'region', 'prefix']) ||
      !fields(credentials, ['accessKeyId', 'secretAccessKey'])) throw Error('STORAGE_CONFIG_INVALID');
  const { provider, bucket, endpoint, region } = config;
  const { accessKeyId, secretAccessKey } = credentials;
  if (!['oss', 'cos', 's3', 'minio'].includes(provider) || !/^[a-z0-9.-]+$/.test(bucket) ||
      !/^[a-z0-9-]+$/.test(region) || !URL.canParse(endpoint) || !/^https?:\/\/[^/?#@\\\s]+\/?$/.test(endpoint)) {
    throw Error('STORAGE_CONFIG_INVALID');
  }
  const common = { bucket, endpoint: new URL(endpoint).origin };
  if (provider === 'cos') return ['cos', { ...common, secret_id: accessKeyId, secret_key: secretAccessKey }];
  if (provider === 'oss') return ['oss', { ...common, access_key_id: accessKeyId, access_key_secret: secretAccessKey }];
  return ['s3', { ...common, region, access_key_id: accessKeyId, secret_access_key: secretAccessKey,
    disable_config_load: 'true', disable_ec2_metadata: 'true' }];
}

export async function openStorage({ root, env, config, credentials, runtime }) {
  if (config === undefined) return createLocalStorage(join(root, 'integrations'));
  const [scheme, options] = settings(config, credentials);
  const Operator = await (runtime ?? createOpenDALRuntime({ root, env })).load();
  let operator;
  try { operator = new Operator(scheme, options); } catch { throw Error('STORAGE_INIT_FAILED'); }
  return createOperatorStorage(operator, config.prefix);
}

export async function testConnection(args) {
  if (!args.config) throw Error('STORAGE_CONFIG_INVALID');
  const { probe } = await openStorage(args);
  const key = `${randomUUID()}.json`;
  const value = JSON.stringify(randomUUID());
  let failure;
  try {
    await probe.write(key, value);
    if (await probe.read(key) !== value || !(await probe.list()).includes(key)) throw Error('STORAGE_PROBE_FAILED');
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await probe.delete(key); } catch (cleanupError) {
      if (!failure) throw cleanupError;
      failure.cleanupError = cleanupError;
    }
  }
}
