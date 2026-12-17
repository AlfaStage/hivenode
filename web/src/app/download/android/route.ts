const apkUrl = "https://expo.dev/artifacts/eas/gpYJlNkW0vzB1F8x_Oyaui7psABjZrtQpe5KTeTFoDQ.apk";

export function GET() {
  return new Response(null, {
    status: 307,
    headers: { Location: apkUrl, "Cache-Control": "no-store" },
  });
}
