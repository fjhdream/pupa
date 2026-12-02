import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type LocalConfig, loadConfig } from "../server/config.ts";

const bundledWeb = fileURLToPath(new URL("../../dist/web", import.meta.url));

export const loadDesktopConfig = (
	env: NodeJS.ProcessEnv,
	userData: string,
): LocalConfig => {
	const {
		PORT: _port,
		PUPA_HOST: _host,
		PUPA_PUBLIC_URL: _publicUrl,
		PUPA_WEB_DIR: _webDir,
		DATABASE_URL: _databaseUrl,
		PUPA_ROLE: _role,
		PUPA_S3_ENDPOINT: _s3Endpoint,
		PUPA_S3_PUBLIC_ENDPOINT: _s3PublicEndpoint,
		PUPA_S3_BUCKET: _s3Bucket,
		PUPA_S3_REGION: _s3Region,
		PUPA_S3_ACCESS_KEY_ID: _s3AccessKeyId,
		PUPA_S3_SECRET_ACCESS_KEY: _s3SecretAccessKey,
		...own
	} = env;
	return {
		...loadConfig(
			own,
			{
				port: 0,
				dataDir: join(userData, "data"),
				webDir: bundledWeb,
			},
			"local",
		),
		port: 0,
	};
};
