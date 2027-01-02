import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { toSearchParams } from "@/app/_ui/display-options";
import { CleanupPage } from "@/app/_ui/files/cleanup-page";
import { requireSession } from "@/lib/auth/page";
import { currentReader } from "../../../../own-workspaces";

export const metadata: Metadata = { title: "Aufräumen – Qatlas One" };

export default async function CleanupInWorkspacePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  await requireSession();
  const actor = await currentReader();
  if (!actor) notFound();
  return (
    <CleanupPage
      actor={actor}
      workspaceId={id}
      place={null}
      query={toSearchParams(await searchParams)}
    />
  );
}
