const apkUrl = "https://expo.dev/artifacts/eas/ZKVdBHVvbAsNeF1sHRJHrL7Vbzp4fmgw52kv7uFJmGY.apk";

export function GET() {
  return new Response(null, {
    status: 307,
    headers: { Location: apkUrl, "Cache-Control": "no-store" },
  });
}
