module.exports = {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/test/**/*.test.js'],
  coverageDirectory: 'coverage',
  coverageReporters: ['html', 'json-summary', 'text'],
}
