import { Request, Response } from "express";
import { clientWorkspaceOf } from "../middleware/require-client-account.middleware";
import ClientDocumentGraphSvc from "../services/client-document-graph.service";

/** The client app's document graph view (ilovelawyer-graphify behind it). No AI runs on these reads. */
export default class ClientDocumentGraphCtrl {
  static async caseGraph(req: Request, res: Response) {
    res.status(200).json(await ClientDocumentGraphSvc.caseGraph(clientWorkspaceOf(req), req.params.caseId, req.query));
  }

  static async localGraph(req: Request, res: Response) {
    res.status(200).json(await ClientDocumentGraphSvc.localGraph(clientWorkspaceOf(req), req.params.caseId, req.params.documentId, req.query));
  }

  static async connections(req: Request, res: Response) {
    res.status(200).json(await ClientDocumentGraphSvc.connections(clientWorkspaceOf(req), req.params.caseId, req.params.documentId, req.query));
  }

  static async setLinkHidden(req: Request, res: Response) {
    res.status(200).json(await ClientDocumentGraphSvc.setLinkHidden(clientWorkspaceOf(req), req.params.caseId, req.params.linkId, req.body));
  }
}
