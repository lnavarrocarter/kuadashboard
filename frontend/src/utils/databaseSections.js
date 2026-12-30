// Health and the advisor live inside the overview of a connection. They keep their own ids, so links
// and the browser history still open the right tab.
export const OVERVIEW_SECTIONS = ['overview', 'health', 'advisor']
export const OVERVIEW_LABELS = { overview: 'databases.overview.summary', health: 'mysql.section.health', advisor: 'mysql.section.advisor' }
export const inOverview = section => OVERVIEW_SECTIONS.includes(section)
