import { PlatformSettings, type Out } from '@deployos/contracts';
import { Injectable } from '@nestjs/common';
import { Config } from './config.js';
import { Db } from './infra.js';

export type SettingsShape = Out<typeof PlatformSettings>;
/** Settings administrators change while the platform runs. Values that were never saved come from the environment. */
@Injectable()
export class Settings {
  constructor(
    private db: Db,
    private config: Config,
  ) {}
  async all(): Promise<SettingsShape> {
    const saved = Object.fromEntries((await this.db.platformSetting.findMany()).map((r) => [r.key, r.value]));
    return PlatformSettings.parse({
      allowRegistration: this.config.ALLOW_REGISTRATION,
      defaultPlanId: 'free',
      deploymentsPaused: false,
      supportEmail: '',
      ...saved,
    });
  }
  async save(next: SettingsShape, userId: string) {
    await this.db.$transaction(
      Object.entries(next).map(([key, value]) =>
        this.db.platformSetting.upsert({
          where: { key },
          create: { key, value, updatedById: userId },
          update: { value, updatedById: userId },
        }),
      ),
    );
  }
}
