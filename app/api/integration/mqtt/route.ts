import { receive } from "@/lib/integration-receive";

/** `POST /api/integration/mqtt`: primirea mesajelor pe canalul MQTT (canalul e impus de rută; același token și același răspuns ca la /api/integration). Pentru JSON-ul ChirpStack trimis de Node-RED. */
export const POST = (req: Request) => receive(req, "mqtt");
