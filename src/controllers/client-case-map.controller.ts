import { Request, Response } from "express";
import { clientWorkspaceOf } from "../middleware/require-client-account.middleware";
import ClientCaseMapSvc from "../services/client-case-map.service";

/** The client app's case map (the Graph tab). Plain reads and one visit stamp; no AI runs here. */
export default class ClientCaseMapCtrl {
  static async caseMap(req: Request, res: Response) {
    res.status(200).json(await ClientCaseMapSvc.caseMap(clientWorkspaceOf(req), req.user.userId, req.params.caseId));
  }

  static async markVisit(req: Request, res: Response) {
    res.status(200).json(await ClientCaseMapSvc.markVisit(clientWorkspaceOf(req), req.user.userId, req.params.caseId));
  }
}
