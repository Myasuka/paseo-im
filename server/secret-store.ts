import { join } from "node:path";
import { z } from "zod";
import { atomicWrite, readJson, WriteChain } from "./files.ts";
import { secretsRoot } from "./paths.ts";
import { SECRET_KEYS, type FieldSpec } from "../shared/channels.ts";
import type { ChannelId } from "../shared/model.ts";
import { UserFacingError } from "../shared/errors.ts";

const secretDocumentSchema = z.record(z.string(), z.string().max(20_000));
type SecretDocument = z.output<typeof secretDocumentSchema>;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Split user-entered fields into non-secret config entries and secrets. */
export function splitFields(
  channel: ChannelId,
  specs: FieldSpec[],
  fields: Record<string, string>,
): { config: Record<string, string>; secrets: Record<string, string> } {
  const secretKeys = SECRET_KEYS[channel];
  const config: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  for (const field of specs) {
    const value = fields[field.key]?.trim() ?? "";
    if (!value && field.required) {
      throw new UserFacingError(`缺少必填字段：${field.label}`);
    }
    if (!value) continue;
    if (secretKeys.includes(field.key)) secrets[field.key] = value;
    else config[field.key] = value;
  }
  return { config, secrets };
}

/** One 0600 JSON file per connection holding only that connection's secrets. */
export class SecretStore {
  private readonly chain = new WriteChain();
  private readonly dir: string;

  constructor(dir: string = secretsRoot()) {
    this.dir = dir;
  }

  private fileFor(id: string): string {
    if (!UUID_PATTERN.test(id)) throw new Error(`Invalid connection id: ${id}`);
    return join(this.dir, `${id}.json`);
  }

  read(id: string): Promise<SecretDocument | undefined> {
    return readJson(this.fileFor(id), secretDocumentSchema.parse);
  }

  write(id: string, secrets: SecretDocument): Promise<void> {
    return this.chain.run(() => atomicWrite(this.fileFor(id), secrets));
  }

  merge(id: string, secrets: SecretDocument): Promise<void> {
    return this.chain.run(async () => {
      const file = this.fileFor(id);
      const current = (await readJson(file, secretDocumentSchema.parse)) ?? {};
      await atomicWrite(file, { ...current, ...secrets });
    });
  }

  async remove(id: string): Promise<void> {
    await this.chain.run(async () => {
      await atomicWrite(this.fileFor(id), {}).catch(() => {});
    });
  }
}
