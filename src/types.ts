export type ServiceRole = 'infra' | 'backend' | 'worker' | 'frontend';
export type ServiceStatus = 'Idle' | 'Waiting' | 'Starting' | 'Running' | 'Failed';
export type HealthCheckType = 'tcp' | 'http' | 'process';

export interface HealthCheckConfig {
  type: HealthCheckType;
  port?: number;
  url?: string;
  path?: string;
}

export interface ComposeServiceConfig {
  file: string;
  service: string;
}

export interface ServiceConfig {
  name: string;
  cwd: string;
  command: string;
  role: ServiceRole;
  port?: number;
  url?: string;
  healthCheck?: HealthCheckConfig;
  dependsOn?: string[];
  bootTimeoutMs?: number;
  required?: boolean;
  envFiles?: string[];
  compose?: ComposeServiceConfig;
}

export interface LaunchPilotConfig {
  version: 1;
  services: ServiceConfig[];
}

export interface ServiceRuntimeState {
  name: string;
  status: ServiceStatus;
  pid?: number;
  activePort?: number;
  url?: string;
  lastError?: string;
  recentOutput?: string[];
}

export const SERVICE_ROLE_ORDER: Record<ServiceRole, number> = {
  infra: 0,
  backend: 1,
  worker: 2,
  frontend: 3,
};

const ROLES = new Set<ServiceRole>(['infra', 'backend', 'worker', 'frontend']);
const HEALTH_CHECK_TYPES = new Set<HealthCheckType>(['tcp', 'http', 'process']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requiredString(record: Record<string, unknown>, key: string, index: number): string {
  const value = record[key];
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`services[${index}].${key} must be a non-empty string.`);
  }
  return value.trim();
}

function validatePort(value: unknown, field: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${field} must be an integer from 1 to 65535.`);
  }
  return value;
}

function validateHealthCheck(value: unknown, index: number): HealthCheckConfig | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value) || typeof value['type'] !== 'string' ||
      !HEALTH_CHECK_TYPES.has(value['type'] as HealthCheckType)) {
    throw new Error(`services[${index}].healthCheck must use tcp, http, or process.`);
  }
  const port = validatePort(value['port'], `services[${index}].healthCheck.port`);
  const url = value['url'];
  const checkPath = value['path'];
  if (url !== undefined && (typeof url !== 'string' || url.trim() === '')) {
    throw new Error(`services[${index}].healthCheck.url must be a non-empty string.`);
  }
  if (checkPath !== undefined && (typeof checkPath !== 'string' || !checkPath.startsWith('/'))) {
    throw new Error(`services[${index}].healthCheck.path must start with "/".`);
  }
  return {
    type: value['type'] as HealthCheckType,
    ...(port !== undefined ? { port } : {}),
    ...(typeof url === 'string' ? { url: url.trim() } : {}),
    ...(typeof checkPath === 'string' ? { path: checkPath } : {}),
  };
}

export function validateLaunchPilotConfig(raw: unknown): LaunchPilotConfig {
  if (!isRecord(raw) || raw['version'] !== 1 || !Array.isArray(raw['services'])) {
    throw new Error('Configuration must contain version 1 and a services array.');
  }

  const names = new Set<string>();
  const services = raw['services'].map((value, index): ServiceConfig => {
    if (!isRecord(value)) {
      throw new Error(`services[${index}] must be an object.`);
    }

    const name = requiredString(value, 'name', index);
    if (names.has(name)) {
      throw new Error(`Duplicate service name "${name}".`);
    }
    names.add(name);

    const role = requiredString(value, 'role', index);
    if (!ROLES.has(role as ServiceRole)) {
      throw new Error(`services[${index}].role must be infra, backend, worker, or frontend.`);
    }
    const dependsOn = value['dependsOn'];
    if (dependsOn !== undefined &&
        (!Array.isArray(dependsOn) || dependsOn.some((entry) => typeof entry !== 'string'))) {
      throw new Error(`services[${index}].dependsOn must be an array of service names.`);
    }
    const bootTimeoutMs = value['bootTimeoutMs'];
    if (bootTimeoutMs !== undefined &&
        (typeof bootTimeoutMs !== 'number' || !Number.isInteger(bootTimeoutMs) || bootTimeoutMs < 1)) {
      throw new Error(`services[${index}].bootTimeoutMs must be a positive integer.`);
    }
    const required = value['required'];
    if (required !== undefined && typeof required !== 'boolean') {
      throw new Error(`services[${index}].required must be a boolean.`);
    }
    const envFiles = value['envFiles'];
    if (envFiles !== undefined &&
        (!Array.isArray(envFiles) || envFiles.some((entry) => typeof entry !== 'string'))) {
      throw new Error(`services[${index}].envFiles must be an array of paths.`);
    }
    const compose = value['compose'];
    if (compose !== undefined &&
        (!isRecord(compose) || typeof compose['file'] !== 'string' ||
          typeof compose['service'] !== 'string')) {
      throw new Error(`services[${index}].compose must contain file and service strings.`);
    }
    const url = value['url'];
    if (url !== undefined && (typeof url !== 'string' || url.trim() === '')) {
      throw new Error(`services[${index}].url must be a non-empty string.`);
    }
    const port = validatePort(value['port'], `services[${index}].port`);
    const healthCheck = validateHealthCheck(value['healthCheck'], index);
    return {
      name,
      cwd: requiredString(value, 'cwd', index),
      command: requiredString(value, 'command', index),
      role: role as ServiceRole,
      ...(port !== undefined ? { port } : {}),
      ...(typeof url === 'string' ? { url: url.trim() } : {}),
      ...(healthCheck ? { healthCheck } : {}),
      ...(Array.isArray(dependsOn) ? { dependsOn: [...dependsOn] as string[] } : {}),
      ...(typeof bootTimeoutMs === 'number' ? { bootTimeoutMs } : {}),
      ...(typeof required === 'boolean' ? { required } : {}),
      ...(Array.isArray(envFiles) ? { envFiles: [...envFiles] as string[] } : {}),
      ...(isRecord(compose)
        ? { compose: { file: String(compose['file']), service: String(compose['service']) } }
        : {}),
    };
  });

  const serviceNames = new Set(services.map((service) => service.name));
  for (const service of services) {
    for (const dependency of service.dependsOn ?? []) {
      if (!serviceNames.has(dependency)) {
        throw new Error(`Service "${service.name}" depends on unknown service "${dependency}".`);
      }
    }
  }
  return { version: 1, services };
}
