import { testReceive } from "@/lib/integration-receive";

/** `POST /api/integration/test`: proba pentru Node-RED — trimiți un obiect sau o LISTĂ de obiecte cu același token ca la primire; nu se salvează nimic, răspunsul arată pe fiecare obiect ce s-ar întâmpla. */
export const POST = (req: Request) => testReceive(req);
