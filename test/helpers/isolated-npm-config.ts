/** Point npm and its descendants at this platform's null device for linked regressions. */
import { devNull } from "node:os";

process.env.NPM_CONFIG_USERCONFIG = devNull;
process.env.npm_config_userconfig = devNull;
