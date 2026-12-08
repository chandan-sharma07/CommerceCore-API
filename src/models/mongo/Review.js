const mongoose = require('mongoose');

const reviewSchema = new mongoose.Schema({
  product_id: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
  user_id: { type: String, required: true, comment: 'MySQL UUID reference' },
  rating: {
    type: Number,
    required: true,
    min: 1,
    max: 5,
    validate: {
      validator: Number.isInteger,
      message: 'Rating must be an integer'
    }
  },
  comment: { type: String, trim: true, maxlength: 1000 }
}, {
  timestamps: true
});

reviewSchema.index({ product_id: 1, user_id: 1 }, { unique: true });
reviewSchema.index({ product_id: 1, createdAt: -1 });

/**
 * Review Mongoose Model
 */
module.exports = mongoose.model('Review', reviewSchema);
