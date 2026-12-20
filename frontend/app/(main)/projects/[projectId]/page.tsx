import { redirect } from 'next/navigation';

interface ProjectPageProps {
  params: Promise<{ projectId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

export default async function ProjectPage({ params, searchParams }: ProjectPageProps) {
  const { projectId } = await params;
  const resolvedSearch = searchParams ? await searchParams : undefined;
  const query = new URLSearchParams();
  if (resolvedSearch) {
    for (const [key, value] of Object.entries(resolvedSearch)) {
      if (typeof value === 'string') query.append(key, value);
      else if (Array.isArray(value)) {
        for (const entry of value) query.append(key, entry);
      }
    }
  }
  const suffix = query.toString();
  redirect(suffix ? `/projects/${projectId}/data?${suffix}` : `/projects/${projectId}/data`);
}






