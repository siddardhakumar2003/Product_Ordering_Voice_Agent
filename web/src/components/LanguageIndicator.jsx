export default function LanguageIndicator({ language }) {
  if (!language) return null;
  return <span className="language-indicator">Language: {language}</span>;
}
