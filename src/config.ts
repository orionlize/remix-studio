/** 本地配置：读取 .env。 */

import { existsSync } from "node:fs";

/** 读取 .env（每行 KEY=VALUE）。已经存在的环境变量优先，不会被覆盖。 */
export function loadDotenv(path = ".env"): void {
  if (existsSync(path)) process.loadEnvFile(path);
}
