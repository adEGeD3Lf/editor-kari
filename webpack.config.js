const path = require('path')

module.exports = {
  mode: 'production',
  entry: './editor.js',
  output: {
    path: path.resolve(__dirname),
    filename: 'editor.bundle.js',
  },
  resolve: { extensions: ['.js'] }
}
