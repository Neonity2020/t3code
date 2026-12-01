import { ProviderDriverKind } from "@t3tools/contracts";
import { defineProviderClient } from "@t3tools/provider-core/client";

import { RpiSettings } from "./settings.ts";

export const rpiClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("rpi"),
  label: "rpi",
  settingsSchema: RpiSettings,
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#0F0F0F", dark: "#F5F5F5" },
    paths: [
      {
        d: "M5 4H19C20.6569 4 22 5.34315 22 7V17C22 18.6569 20.6569 20 19 20H5C3.34315 20 2 18.6569 2 17V7C2 5.34315 3.34315 4 5 4ZM5 6C4.44772 6 4 6.44772 4 7V17C4 17.5523 4.44772 18 5 18H19C19.5523 18 20 17.5523 20 17V7C20 6.44772 19.5523 6 19 6H5Z",
        fillRule: "evenodd",
      },
      {
        d: "M7.2 9.2L10.6 12L7.2 14.8L8.5 16.3L13.7 12L8.5 7.7L7.2 9.2ZM13 15.5H17V13.5H13V15.5Z",
      },
    ],
  },
});
