interface BlogPostPageProps {
  params: Promise<{ slug: string }>;
}

export default async function BlogPostPage({ params }: BlogPostPageProps) {
  const { slug } = await params;
  return (
    <article>
      <h1>Post</h1>
      <p>{slug}</p>
    </article>
  );
}
