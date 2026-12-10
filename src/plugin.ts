import streamDeck from "@elgato/streamdeck";
import { type GlobalSettings, UsageAction } from "./actions/usage";

streamDeck.logger.setLevel("info");

const usage = new UsageAction();
streamDeck.actions.registerAction(usage);
streamDeck.settings.onDidReceiveGlobalSettings<GlobalSettings>((ev) => usage.setGateway(ev.settings));

await streamDeck.connect();
usage.setGateway(await streamDeck.settings.getGlobalSettings<GlobalSettings>());
