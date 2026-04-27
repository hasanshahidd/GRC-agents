import { redirect } from "next/navigation";

type LoginPageProps = {
  searchParams?: {
    redirect?: string;
  };
};

export default function LoginPage({ searchParams }: LoginPageProps) {
  const loginBaseUrl = process.env.NEXT_PUBLIC_LOGIN_URL || "http://localhost:3000/login";
  const nextUrl = searchParams?.redirect
    ? `${loginBaseUrl}?redirect=${encodeURIComponent(searchParams.redirect)}`
    : loginBaseUrl;

  redirect(nextUrl);
}
