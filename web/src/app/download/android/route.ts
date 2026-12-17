const apkUrl = "https://expo.dev/artifacts/eas/rxQP2e-hoHFp7XdaoR3rivCtuLVNsBvF0q6Cod8KD3s.apk";

export function GET() {
  return new Response(null, {
    status: 307,
    headers: { Location: apkUrl, "Cache-Control": "no-store" },
  });
}
