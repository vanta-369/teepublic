// GET /start?plan=pro_monthly|pro_quarterly|pro_yearly
//
// Where the pricing page's plan buttons point.
//   signed out -> /signup?plan=X   (the plan is saved on the account at signup
//                                   and survives email verification + approval)
//   signed in  -> /subscribe?plan=X  (the payment page; middleware still applies:
//                 unverified / unapproved / suspended accounts are routed to
//                 their state page, never to checkout)
//
// Public in the middleware (it must work signed out). It only reads the
// session; it grants nothing and never decides trial eligibility - the
// checkout API does that on the server.

import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { asSelectablePlan } from "@/lib/accessLabel";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const plan = asSelectablePlan(req.nextUrl.searchParams.get("plan"));
  const url = req.nextUrl.clone();
  url.search = "";

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    url.pathname = "/signup";
  } else {
    url.pathname = plan ? "/subscribe" : "/dashboard/subscription";
    // Remember the choice on the account too: if the account is still
    // pending verification/approval, middleware drops the query string on its
    // way to the state page, and this is what preselects it later.
    if (plan && user.user_metadata?.selected_plan !== plan) {
      await supabase.auth.updateUser({ data: { selected_plan: plan } });
    }
  }
  if (plan) url.searchParams.set("plan", plan);
  return NextResponse.redirect(url, 303);
}
