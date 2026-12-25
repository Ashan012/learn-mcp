import { betterAuth } from "better-auth";
import { authPlugins } from "./auth-plugins";

export type AuthEnv = {
  AUTH_DB: D1Database;
  BETTER_AUTH_SECRET: string;
  BETTER_AUTH_URL: string;
};

export const authBaseUrl = (env: AuthEnv) => env.BETTER_AUTH_URL.replace(/\/+$/, "");

export const mcpResourceUrl = (env: AuthEnv) => `${authBaseUrl(env)}/mcp`;

type CreatedUser = { id: string; name?: string | null; email?: string | null };

function buildAuth(env: AuthEnv, onUserCreated: (user: CreatedUser) => Promise<void>) {
  return betterAuth({
    appName: "learn-mcp-step-05",
    baseURL: authBaseUrl(env),
    secret: env.BETTER_AUTH_SECRET,
    database: env.AUTH_DB,
    trustedOrigins: [authBaseUrl(env)],
    emailAndPassword: { enabled: true },
    // The OAuth provider owns /oauth2/token; Better Auth's own token route
    // would be a second way to mint tokens.
    disabledPaths: ["/token"],
    databaseHooks: {
      user: { create: { after: onUserCreated } },
    },
    plugins: authPlugins({ resource: mcpResourceUrl(env), db: env.AUTH_DB }),
  });
}

/**
 * Better Auth is built per request, because its D1 binding and secrets only
 * exist inside a request. It keeps no state of its own in the Worker.
 */
export function createAuth(env: AuthEnv) {
  // The sign-up hook runs after this function has returned, so reading the
  // finished instance through the holder is safe.
  const holder = {} as { auth: ReturnType<typeof buildAuth> };

  holder.auth = buildAuth(env, async (user) => {
    await holder.auth.api.createOrganization({
      body: {
        name: user.name ? `${user.name}'s company` : `${user.email ?? "Personal"}'s company`,
        slug: `org-${user.id.toLowerCase()}`,
        userId: user.id,
      },
    });
  });

  return holder.auth;
}
