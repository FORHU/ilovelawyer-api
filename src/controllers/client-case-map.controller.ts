import { Request, Response } from "express";
import { clientWorkspaceOf } from "../middleware/require-client-account.middleware";
import ClientCaseMapSvc from "../services/client-case-map.service";
import { isTimeZone } from "../utils/case-map";

/** The client app's case map (the Graph tab). Plain reads and one visit stamp; no AI runs here. */
export default class ClientCaseMapCtrl {
  static async caseMap(req: Request, res: Response) {
    // ?tz= is the client's time zone, so a date's days left count from their own today.
    const tz = isTimeZone(req.query.tz) ? req.query.tz : "UTC";
    res.status(200).json(await ClientCaseMapSvc.caseMap(clientWorkspaceOf(req), req.user.userId, req.params.caseId, new Date(), tz));
  }

  static async markVisit(req: Request, res: Response) {
    res.status(200).json(await ClientCaseMapSvc.markVisit(clientWorkspaceOf(req), req.user.userId, req.params.caseId));
  }
}
