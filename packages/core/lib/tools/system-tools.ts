/**
 * System tools — worker-side system operations.
 *
 * The restart tool lives in lib/worker-host.ts (RESTART_TOOL): whichever process hosts the worker answers it.
 * This file is kept for any future worker-side system tools.
 */

import type { ToolDef } from "../types.ts";

export const systemTools: ToolDef[] = [];
