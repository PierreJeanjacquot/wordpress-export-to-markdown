import chalk from 'chalk';
import fs from 'fs';
import * as luxon from 'luxon';
import * as data from './data.js';
import * as frontmatter from './frontmatter.js';
import * as shared from './shared.js';
import * as translator from './translator.js';

export async function parseFilePromise() {
	shared.logHeading('Parsing');
	const content = await fs.promises.readFile(shared.config.input, 'utf8');
	const rssData = await data.load(content);
	const allPostData = rssData.child('channel').children('item');

	const postTypes = getPostTypes(allPostData);
	const attachmentsById = collectAttachmentsById(allPostData);
	const posts = collectPosts(allPostData, postTypes, attachmentsById);

	const images = [];
	if (shared.config.saveImages === 'attached' || shared.config.saveImages === 'all') {
		images.push(...collectAttachedImages(allPostData));
	}
	if (shared.config.saveImages === 'scraped' || shared.config.saveImages === 'all') {
		images.push(...collectScrapedImages(allPostData, postTypes));
	}

	mergeImagesIntoPosts(images, posts);
	populateFrontmatter(posts);

	return posts;
}

function getPostTypes(allPostData) {
	// search export file for all post types minus some specific types we don't want
	const postTypes = [...new Set(allPostData // new Set() is used to dedupe array
		.map((postData) => postData.childValue('post_type'))
		.filter((postType) => ![
			'attachment',
			'revision',
			'nav_menu_item',
			'custom_css',
			'customize_changeset',
			'oembed_cache',
			'user_request',
			'wp_block',
			'wp_global_styles',
			'wp_navigation',
			'wp_template',
			'wp_template_part'
		].includes(postType))
	)];

	// change order to "post", "page", then all custom post types (alphabetically)
	prioritizePostType(postTypes, 'page');
	prioritizePostType(postTypes, 'post');

	return postTypes;
}

function getItemsOfType(allPostData, type) {
	return allPostData.filter((item) => item.childValue('post_type') === type);
}

function collectPosts(allPostData, postTypes, attachmentsById) {
	let allPosts = [];
	postTypes.forEach((postType) => {
		const postsForType = getItemsOfType(allPostData, postType)
			.filter((postData) => postData.childValue('status') !== 'trash')
			.filter((postData) => !(postType === 'page' && postData.childValue('post_name') === 'sample-page'))
			.map((postData) => buildPost(postData, attachmentsById));

		if (postsForType.length > 0) {
			if (postType === 'post') {
				console.log(`${postsForType.length} normal posts found.`);
			} else if (postType === 'page') {
				console.log(`${postsForType.length} pages found.`);
			} else {
				console.log(`${postsForType.length} custom "${postType}" posts found.`);
			}
		}

		allPosts.push(...postsForType);
	});

	return allPosts;
}

function buildPost(data, attachmentsById) {
	const { content, galleryImageUrls } = expandGalleries(data.childValue('encoded'), attachmentsById);

	return {
		// full raw post data
		data,

		// body content converted to markdown
		content: translator.getPostContent(content),

		// particularly useful values for all sorts of things
		type: data.childValue('post_type'),
		id: data.childValue('post_id'),
		isDraft: data.childValue('status') === 'draft',
		slug: decodeURIComponent(data.childValue('post_name')),
		date: getPostDate(data),
		coverImageId: getPostMetaValue(data, '_thumbnail_id'),

		// gallery images are known now, others are possibly added later in mergeImagesIntoPosts()
		imageUrls: shared.config.saveImages === 'none' ? [] : galleryImageUrls,

		// possibly set later in mergeImagesIntoPosts()
		coverImage: undefined
	};
}

function collectAttachmentsById(allPostData) {
	const attachmentsById = new Map();
	getItemsOfType(allPostData, 'attachment').forEach((attachment) => {
		const url = attachment.optionalChildValue('attachment_url');
		if (isImageUrl(url)) {
			attachmentsById.set(attachment.childValue('post_id'), {
				url,
				// WordPress uses the attachment title as default alt text when inserting an image
				title: attachment.optionalChildValue('title') ?? ''
			});
		}
	});
	return attachmentsById;
}

// replace [gallery ids="1,2,3"] shortcodes with <img> tags, since the shortcode
// only references attachment ids that are otherwise lost during conversion
function expandGalleries(content, attachmentsById) {
	const galleryImageUrls = new Set();
	content = content.replace(/\[gallery\b([^\]]*)\]/g, (shortcode, attributes) => {
		const idsMatch = attributes.match(/\bids=["']?([\d,\s]+)/);
		if (!idsMatch) {
			console.log(chalk.red('✗') + ` Gallery without ids left as is: ${shortcode}`);
			return shortcode;
		}

		const imgs = idsMatch[1].split(',').map((id) => id.trim()).filter(Boolean).map((id) => {
			const attachment = attachmentsById.get(id);
			if (!attachment) {
				console.log(chalk.red('✗') + ` Gallery image ${id} not found in export (or not an image).`);
				return '';
			}
			const { url, title } = attachment;
			galleryImageUrls.add(url);
			const src = shared.config.saveImages === 'none' ? url : 'images/' + shared.getFilenameFromUrl(url);
			return `<img src="${src}" alt="${escapeHtmlAttribute(title)}">`;
		});

		// images are kept together in one paragraph
		return '\n\n' + imgs.filter(Boolean).join('') + '\n\n';
	});
	return { content, galleryImageUrls: [...galleryImageUrls] };
}

function escapeHtmlAttribute(value) {
	return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

function getPostDate(data) {
	const date = luxon.DateTime.fromRFC2822(data.childValue('pubDate'), { zone: shared.config.timezone });
	return date.isValid ? date : undefined;
}

function getPostMetaValue(data, key) {
	const metas = data.children('postmeta');
	const meta = metas.find((meta) => meta.childValue('meta_key') === key);
	return meta ? meta.childValue('meta_value') : undefined;
}

function collectAttachedImages(allPostData) {
	const images = getItemsOfType(allPostData, 'attachment')
		// filter to certain image file types
		.filter((attachment) => {
			return isImageUrl(attachment.childValue('attachment_url'));
		})
		.map((attachment) => ({
			id: attachment.childValue('post_id'),
			postId: attachment.optionalChildValue('post_parent') ?? 'nope', // may not exist (cover image in a squarespace export, for example)
			url: attachment.childValue('attachment_url')
		}));

	console.log(images.length + ' attached images found.');
	return images;
}

function collectScrapedImages(allPostData, postTypes) {
	const images = [];
	postTypes.forEach((postType) => {
		getItemsOfType(allPostData, postType).forEach((postData) => {
			const postId = postData.childValue('post_id');
			
			const postContent = postData.childValue('encoded');
			const scrapedUrls = [...postContent.matchAll(/<img(?=\s)[^>]+?(?<=\s)src="(.+?)"[^>]*>/gi)].map((match) => match[1]);
			scrapedUrls.forEach((scrapedUrl) => {
				let url;
				if (isAbsoluteUrl(scrapedUrl)) {
					url = scrapedUrl;
				} else {
					const postLink = postData.childValue('link');
					if (isAbsoluteUrl(postLink)) {
						url = new URL(scrapedUrl, postLink).href;
					} else {
						throw new Error(`Unable to determine absolute URL from scraped image URL '${scrapedUrl}' and post link URL '${postLink}'.`);
					}
				}

				images.push({
					id: 'nope', // scraped images don't have an id
					postId,
					url
				});
			});
		});
	});

	console.log(images.length + ' images scraped from post body content.');
	return images;
}

function mergeImagesIntoPosts(images, posts) {
	images.forEach((image) => {
		posts.forEach((post) => {
			let shouldAttach = false;

			// this image was uploaded as an attachment to this post
			if (image.postId === post.id) {
				shouldAttach = true;
			}

			// this image was set as the featured image for this post
			if (image.id === post.coverImageId) {
				shouldAttach = true;
				post.coverImage = shared.getFilenameFromUrl(image.url);
			}

			if (shouldAttach && !post.imageUrls.includes(image.url)) {
				post.imageUrls.push(image.url);
			}
		});
	});
}

function populateFrontmatter(posts) {
	posts.forEach((post) => {
		post.frontmatter = {};
		shared.config.frontmatterFields.forEach((field) => {
			const [key, alias] = field.split(':');

			let frontmatterGetter = frontmatter[key];
			if (!frontmatterGetter) {
				throw `Could not find a frontmatter getter named "${key}".`;
			}

			post.frontmatter[alias ?? key] = frontmatterGetter(post);
		});
	});
}

function prioritizePostType(postTypes, postType) {
	const index = postTypes.indexOf(postType);
	if (index !== -1) {
		postTypes.splice(index, 1);
		postTypes.unshift(postType);
	}
}

function isImageUrl(url) {
	return Boolean(url) && (/\.(gif|jpe?g|png|webp)(\?|$)/i).test(url);
}

function isAbsoluteUrl(url) {
	return (/^https?:\/\//i).test(url);
}
