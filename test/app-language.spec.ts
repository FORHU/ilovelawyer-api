import { expect } from "chai";
import { describe, it } from "mocha";
import { currentAppLanguage, parseAppLanguage, withAppLanguage } from "../src/context/app-language";

describe("X-App-Language", () => {
  it("takes en, ko and tl, with or without a region, and nothing else", () => {
    expect(parseAppLanguage("en")).to.equal("en");
    expect(parseAppLanguage("KO")).to.equal("ko");
    expect(parseAppLanguage("tl-PH")).to.equal("tl");
    expect(parseAppLanguage("en_GB")).to.equal("en");
    expect(parseAppLanguage("fr")).to.equal(undefined);
    expect(parseAppLanguage("")).to.equal(undefined);
    expect(parseAppLanguage(undefined)).to.equal(undefined);
    expect(parseAppLanguage(["ko", "en"])).to.equal("ko");
  });

  it("is the request's language for everything the request goes on to do, and nothing outside it", async () => {
    expect(currentAppLanguage()).to.equal(undefined);
    let seen: string | undefined;
    await new Promise<void>((resolve) => {
      withAppLanguage({ headers: { "x-app-language": "en" } } as never, {} as never, () => {
        setTimeout(() => { seen = currentAppLanguage(); resolve(); }, 5);
      });
    });
    expect(seen).to.equal("en");
    expect(currentAppLanguage()).to.equal(undefined);
  });

  it("leaves the language unset when the request sends none", async () => {
    let seen: string | undefined = "unset";
    withAppLanguage({ headers: {} } as never, {} as never, () => { seen = currentAppLanguage(); });
    expect(seen).to.equal(undefined);
  });
});
