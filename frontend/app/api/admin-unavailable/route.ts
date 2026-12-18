export function GET() {
  return Response.json(
    { error: "Admin access is temporarily unavailable" },
    {
      status: 503,
      headers: {
        // Prevent browsers and CDNs from caching this temporary 503 response.
        "Cache-Control": "no-store",
      },
    },
  );
}