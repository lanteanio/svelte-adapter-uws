/**
 * The close code a client sends when it leaves for good (`close({ leave: true })`
 * in the bundled client). Every surface reports it to the close hook as
 * `ctx.leave === true`, so a plugin can tell a departure from a dropped network
 * path. It is a statement of intent by the client, not proof of anything: it
 * only ever makes a departure take effect sooner.
 */
export const LEAVE_CLOSE_CODE = 4410;
