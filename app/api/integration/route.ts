import { receive } from "@/lib/integration-receive";

/**
 * INTEGRARE — `POST /api/integration`: primește date direct de la rețeaua LoRaWAN / antene; canalul (MQTT / HTTP) se deduce din format sau se impune cu antetul
 * `X-Integration-Channel` / `?channel=`. Contractul complet (200 = salvat durabil, 401 / 413 / 503, dubluri, format) e în lib/integration-receive.ts.
 * Canalele se pot trimite și pe rute separate: `POST /api/integration/mqtt` și `POST /api/integration/http` (comparația lor: pagina Integrare API).
 */
export const POST = (req: Request) => receive(req);
