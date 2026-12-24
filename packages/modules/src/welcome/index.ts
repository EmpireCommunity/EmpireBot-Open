import {
  type ModuleManifest,
  NO_MEMBER_DATA,
} from "@empirecommunity/bot-contracts";
import { z } from "zod";

/** Welcome and farewell texts (docs/contracts/joining-roles.md, "Welcome text"). Off until staff turn it on. */

export const MAX_TEXT = 1000;

const snowflake = z.string().regex(/^[0-9]{1,20}$/);
const channel = snowflake.nullable().default(null);
// Staff text, posted for everybody. A masked link would hide where it goes; PostgreSQL stores no NUL.
const text = z
  .string()
  .min(1)
  .max(MAX_TEXT)
  .refine(
    (value) => !value.includes("](") && !value.includes("\u0000"),
    "a masked link",
  )
  .nullable()
  .default(null);

export const welcomeSettingsSchema = z.strictObject({
  welcomeChannelId: channel,
  welcomeText: text,
  farewellChannelId: channel,
  farewellText: text,
});

// Every part of the settings screen asks again.
const SCREEN = {
  capability: "welcome.configure",
  command: "welcome.settings",
} as const;
const textInput = [
  { id: "text", style: "paragraph" as const, maxLength: MAX_TEXT },
];

export const welcomeManifest = {
  id: "welcome",
  botPermissions: ["ViewChannel", "SendMessages"],
  capabilities: [{ key: "welcome.configure", sensitive: true }],
  commands: [
    {
      key: "welcome.settings",
      capability: "welcome.configure",
      defer: "ephemeral",
      cooldownSeconds: 3,
    },
  ],
  components: [
    { action: "welcome-channel", type: "select", ...SCREEN, defer: "update" },
    { action: "farewell-channel", type: "select", ...SCREEN, defer: "update" },
    // No defer: opening the modal is the first response.
    { action: "welcome-write", type: "button", ...SCREEN },
    { action: "farewell-write", type: "button", ...SCREEN },
    {
      action: "welcome-text",
      type: "modal",
      ...SCREEN,
      defer: "ephemeral",
      fields: textInput,
    },
    {
      action: "farewell-text",
      type: "modal",
      ...SCREEN,
      defer: "ephemeral",
      fields: textInput,
    },
  ],
  settings: {
    version: 1,
    schema: welcomeSettingsSchema,
    defaults: {
      welcomeChannelId: null,
      welcomeText: null,
      farewellChannelId: null,
      farewellText: null,
    },
    upgrade: (data: unknown) => data,
    capability: "welcome.configure",
    announce: [
      "welcomeChannelId",
      "welcomeText",
      "farewellChannelId",
      "farewellText",
    ],
  },
  // Settings hold channel ids and staff text, never member ids; no name is stored.
  data: NO_MEMBER_DATA,
} satisfies ModuleManifest;
