import { makeHandler, req, HOST, ORG } from "./helpers";

// Site media (photos/videos) is uploaded once, to the app's PRODUCTION folder
// (`_appstatic/<org>/<app>/_media/`). A staging host maps every other
// /static/* path to the '--stg' folder, so without this branch its media
// answered 403. The edge now reads /static/_media/* from the production
// folder on both hosts — no copy into '--stg'.

const staging = { [HOST]: JSON.stringify({ o: ORG, a: "shop", e: "s" }) };
const production = { [HOST]: JSON.stringify({ o: ORG, a: "shop" }) };

describe("apphost router: site media on the staging host", () => {
  it("serves /static/_media/* of a staging host from the PRODUCTION folder", async () => {
    const { handler } = makeHandler(staging);
    expect((await handler(req(HOST, "/static/_media/x.jpg"))).uri).toBe(`/_appstatic/${ORG}/shop/_media/x.jpg`);
  });

  it("keeps every other /static/* path of a staging host on the --stg folder", async () => {
    const { handler } = makeHandler(staging);
    expect((await handler(req(HOST, "/static/other.css"))).uri).toBe(`/_appstatic/${ORG}/shop--stg/other.css`);
  });

  it("does not treat a mere '_media' prefix (no slash) as media", async () => {
    const { handler } = makeHandler(staging);
    expect((await handler(req(HOST, "/static/_mediax"))).uri).toBe(`/_appstatic/${ORG}/shop--stg/_mediax`);
    expect((await handler(req(HOST, "/static/_mediax/a.jpg"))).uri).toBe(`/_appstatic/${ORG}/shop--stg/_mediax/a.jpg`);
  });

  it("leaves the production host unchanged", async () => {
    const { handler } = makeHandler(production);
    expect((await handler(req(HOST, "/static/_media/x.jpg"))).uri).toBe(`/_appstatic/${ORG}/shop/_media/x.jpg`);
    expect((await handler(req(HOST, "/static/other.css"))).uri).toBe(`/_appstatic/${ORG}/shop/other.css`);
  });
});
